import subprocess
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import ModuleType
from uuid import uuid4

import pytest
import testkit

from metrics_book.dev.test_resources import owned_arguments

REPOSITORY = Path(__file__).resolve().parents[2]
PREFIX = f"mb-{REPOSITORY.name}-packages"
HASH = "9618695a6ec4f50412e7072e5d78910a00b4111d0b9b549e4a3d60bc321e7807"
NO_SYSTEM_PIP = (
    "from pathlib import Path; "
    "assert not list(Path('/usr/local/lib/python3.13/site-packages').glob('pip*')); "
    "assert not list(Path('/usr/local/bin').glob('pip*')); "
    "assert not list("
    "Path('/usr/local/lib/python3.13/ensurepip/_bundled').glob('pip-*'))"
)


def container(stem: str = PREFIX) -> str:
    # `docker run --rm` can return before the daemon has removed the
    # container, so a reused name clashes with the next probe under load.
    return f"{stem}-{uuid4().hex[:8]}"


def docker(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["docker", *owned_arguments(args)],
        cwd=REPOSITORY,
        text=True,
        capture_output=True,
        check=False,
    )


def successful(*args: str) -> str:
    result = docker(*args)
    assert result.returncode == 0, result.stdout + result.stderr
    return result.stdout


@pytest.fixture(scope="module")
def base(docker_engine: None) -> str:
    return testkit.core_image("jobs")


@pytest.fixture
def project(tmp_path: Path) -> Path:
    root = testkit.project(tmp_path / "project", "package_probe")
    (root / "transform/dbt_project.yml").unlink()
    probe = root / "pipelines/probe"
    probe.mkdir()
    (probe / "__init__.py").write_text(
        "def source():\n"
        "    import os, boltons, tabulate\n"
        "    assert os.getuid() == 1000\n"
        "    assert '/project/python_packages/' in boltons.__file__\n"
        "    assert '/site-packages/' in tabulate.__file__\n"
        "    print('pipeline imported package as uid 1000')\n"
        "    raise SystemExit(0)\n"
    )
    return root


def build(project: Path, base: str, tag: str) -> subprocess.CompletedProcess[str]:
    return docker(
        "build",
        "--memory=512m",
        "-f",
        str(REPOSITORY / "stack/project/jobs.Dockerfile"),
        "--build-arg",
        f"BASE_IMAGE={base}",
        "--build-arg",
        f"DBT_PACKAGES_IMAGE={base}",
        "-t",
        tag,
        str(project),
    )


def run(image: str, program: str, uid: int = 1000, stem: str = PREFIX) -> str:
    return successful(
        "run",
        "--rm",
        "--init",
        "--pids-limit=64",
        "--name",
        container(stem),
        "--memory=512m",
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges:true",
        f"--user={uid}:1000",
        "--entrypoint=/app/.venv/bin/python3",
        image,
        "-I",
        "-c",
        program,
    )


def test_core_runtime_has_no_system_pip(base: str) -> None:
    run(base, NO_SYSTEM_PIP)


def test_optional_image_and_load_boundary(project: Path, base: str) -> None:
    image = f"{PREFIX}:project"
    try:
        result = build(project, base, image)
        assert result.returncode == 0, result.stdout + result.stderr
        run(image, NO_SYSTEM_PIP)
        run(
            image,
            "from pathlib import Path; "
            "assert not Path('/project/python_packages').exists()",
        )
        without = int(successful("image", "inspect", "--format={{.Size}}", image))
        (project / "pipelines/requirements.lock").write_text(
            f"boltons==24.0.0 --hash=sha256:{HASH}\n"
        )
        result = build(project, base, image)
        assert result.returncode == 0, result.stdout + result.stderr
        run(image, NO_SYSTEM_PIP)
        with_package = int(successful("image", "inspect", "--format={{.Size}}", image))
        print(f"image bytes: without={without}, with={with_package}")
        for uid in (1000, 1001):
            run(
                image,
                "from pathlib import Path; import os; "
                "p=Path('/project/python_packages'); assert p.stat().st_uid == 0; "
                "assert all(f.stat().st_uid == 0 and not f.stat().st_mode & 0o022 "
                "for f in [p, *p.rglob('*')]); "
                "assert all(not os.access(f, os.W_OK) for f in [p, *p.rglob('*')])",
                uid,
            )
        run(
            image,
            "import importlib.util; from metrics_book_runner.jobs import transform; "
            "assert importlib.util.find_spec('boltons') is None",
        )
        # Plant an unimported core module name in the added folder.
        extra = project / "clash.Dockerfile"
        extra.write_text(
            f"FROM {image}\nUSER root\n"
            "RUN echo 'raise RuntimeError(\"shadowed core\")' "
            "> /project/python_packages/tabulate.py\nUSER 1000:1000\n"
        )
        successful(
            "build",
            "--memory=512m",
            "-f",
            str(extra),
            "-t",
            f"{PREFIX}:clash",
            str(project),
        )
        assert "pipeline imported package as uid 1000" in run(
            f"{PREFIX}:clash",
            "from pathlib import Path; "
            "from metrics_book_runner.jobs.load import load_in_child; "
            "load_in_child('probe', Path('/project'), Path('/tmp/report.json'))",
        )
    finally:
        successful("image", "rm", image)
        if docker("image", "inspect", f"{PREFIX}:clash").returncode == 0:
            successful("image", "rm", f"{PREFIX}:clash")


@pytest.mark.parametrize(
    "version,hash_value,message",
    [
        ("24.0.0", "0" * 64, "HASHES"),
        (
            "16.0.0",
            "acda9a85e7ecdb7337215d92a9e607b4a36d2f4576a70ffaa8eea0ea93452c81",
            "No matching distribution",
        ),
    ],
)
def test_build_refuses_untrusted_artifact(
    project: Path, base: str, version: str, hash_value: str, message: str
) -> None:
    (project / "pipelines/requirements.lock").write_text(
        f"boltons=={version} --hash=sha256:{hash_value}\n"
    )
    image = f"{PREFIX}:refused"
    result = build(project, base, image)
    try:
        assert result.returncode != 0
        assert message in result.stdout + result.stderr
    finally:
        if docker("image", "inspect", image).returncode == 0:
            successful("image", "rm", image)


@pytest.fixture(scope="module")
def traced_base(base: str) -> str:
    return testkit.image(
        f"FROM {base}\nUSER root\n"
        "COPY <<'PYTHON' /usr/local/lib/python3.13/site-packages/sitecustomize.py\n"
        "import sys\n"
        "def trace(event, args):\n"
        "    if event == 'cpython.run_module' and args == ('pip',):\n"
        '        print("PIP_STARTED", sys.argv, flush=True)\n'
        "sys.addaudithook(trace)\n"
        "PYTHON\nUSER 1000:1000\n",
        base=base,
        options=("--memory=512m",),
    )


@pytest.mark.parametrize(
    "content",
    [
        b"boltons==24.0.0 --hash=sha256:" + b"a" * 64 + b" ; python_version > '3'\n",
        b"boltons==24.0.0 --hash=sha256:" + b"a" * 64 + b" # inline\n",
        b"boltons==24.0.0\t--hash=sha256:" + b"a" * 64 + b"\n",
        b"boltons==24.0.0 --hash=sha256:" + b"A" * 64 + b"\n",
        b"boltons==24.0.0 \\ \n    --hash=sha256:" + b"a" * 64 + b"\n",
        b"# coding: utf-7\n# +AAo---index-url http://127.0.0.1:9\n",
        b"# coding: latin-1\n# \x85--index-url http://127.0.0.1:9\n",
        b"# coding: unicode_escape\n# \\x0a--no-binary=:all:\n",
        b"boltons==24.0.0 --hash=sha256:" + b"a" * 64 + b" \\#\n--no-binary=:all:\n",
        b"--no-binary=:all:\n",
        b"--index-url http://127.0.0.1:9\n",
        b"boltons @ https://example.invalid/outside.whl\n",
    ],
)
def test_bad_lock_stops_before_pip(
    project: Path, traced_base: str, content: bytes
) -> None:
    (project / "pipelines/requirements.lock").write_bytes(content)
    image = f"{PREFIX}:invalid"
    result = docker(
        "build",
        "--network=none",
        "--memory=512m",
        "--progress=plain",
        "-f",
        str(REPOSITORY / "stack/project/jobs.Dockerfile"),
        "--build-arg",
        f"BASE_IMAGE={traced_base}",
        "--build-arg",
        f"DBT_PACKAGES_IMAGE={traced_base}",
        "-t",
        image,
        str(project),
    )
    try:
        assert result.returncode != 0
        output = result.stdout + result.stderr
        assert '"code": "python_packages.' in output
        assert "PIP_STARTED" not in output
    finally:
        if docker("image", "inspect", image).returncode == 0:
            successful("image", "rm", image)


def test_stack_directory_cannot_bypass_build_check(
    project: Path, traced_base: str
) -> None:
    (project / "stack.yml").unlink()
    (project / "stack.yml").mkdir()
    test_bad_lock_stops_before_pip(
        project, traced_base, b"--index-url http://127.0.0.1:9\n"
    )


def test_load_import_does_not_expose_packages_to_worker(
    project: Path, base: str
) -> None:
    (project / "pipelines/requirements.lock").write_text(
        f"boltons==24.0.0 --hash=sha256:{HASH}\n"
    )
    image = f"{PREFIX}:worker-import"
    result = build(project, base, image)
    try:
        assert result.returncode == 0, result.stdout + result.stderr
        run(
            image,
            "import importlib.util; from metrics_book_runner.jobs import load; "
            "assert importlib.util.find_spec('boltons') is None",
            1001,
        )
        for uid in (1000, 1001):
            successful(
                "run",
                "--rm",
                "--name",
                container(),
                "--memory=512m",
                "--network=none",
                "--cap-drop=ALL",
                "--security-opt=no-new-privileges:true",
                f"--user={uid}:1000",
                "--entrypoint=/app/.venv/bin/python3",
                image,
                "-I",
                "-c",
                "import os; from pathlib import Path; "
                "p=Path('/project/python_packages'); "
                "assert not os.access(p, os.W_OK); "
                "assert all(not os.access(f, os.W_OK) for f in p.rglob('*'))",
            )
    finally:
        if docker("image", "inspect", image).returncode == 0:
            successful("image", "rm", image)


@pytest.fixture(name="docker")
def package_docker(
    docker_engine: None,
) -> Callable[..., subprocess.CompletedProcess[str]]:
    return docker


def test_scanner_extracts_the_hashed_project_lock(
    docker: Callable[..., subprocess.CompletedProcess[str]],
    project: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import json

    from metrics_book.checks.registry import checks_for, invocations
    from metrics_book.checks.tools import TOOLS

    path = project / "pipelines/requirements.lock"
    path.write_text(f"boltons==24.0.0 --hash=sha256:{HASH}\n")
    monkeypatch.chdir(project)
    (check,) = [
        check
        for check in checks_for([path], all=True)
        if check.name == "osv_python_packages"
    ]
    assert "requirements.txt:" in " ".join(check.argv)
    (invocation,) = invocations(check, [Path("pipelines/requirements.lock")])
    result = docker(
        "run",
        "--rm",
        "--name",
        container(f"{PREFIX}-osv"),
        "--memory=512m",
        "--volume",
        f"{project}:/src:ro",
        "--workdir",
        "/src",
        TOOLS["osv-scanner"].image,
        *invocation.argv[1:],
        "--all-packages",
        "--format=json",
    )
    assert result.returncode == 0, result.stdout + result.stderr
    package = json.loads(result.stdout)["results"][0]["packages"][0]["package"]
    assert (package["name"], package["version"], package["ecosystem"]) == (
        "boltons",
        "24.0.0",
        "PyPI",
    )


# The emulated core's venv is built as source. Bytecode is the same on every
# architecture, so the host's Python compiles it, natively, into the core the
# emulated load child runs: importing dlt from source under emulation was most
# of the test (230 of its 400 seconds). Production images compile it at build.
NATIVE_BYTECODE = """\
ARG NATIVE
ARG FOREIGN
FROM ${FOREIGN} AS foreign
FROM --platform=$BUILDPLATFORM ${NATIVE} AS compile
USER 0
COPY --from=foreign /app/.venv/lib/python3.13/site-packages /site-packages
COPY compile.py /compile.py
RUN ["/usr/local/bin/python3", "-I", "/compile.py"]
FROM foreign
COPY --from=compile /out/ /app/.venv/lib/python3.13/site-packages/
"""
COMPILE = """\
import compileall
import pathlib
import shutil

if __name__ == "__main__":
    compileall.compile_dir(
        "/site-packages",
        quiet=2,
        workers=0,
        invalidation_mode=compileall.py_compile.PycInvalidationMode.CHECKED_HASH,
    )
    root, out = pathlib.Path("/site-packages"), pathlib.Path("/out")
    out.mkdir()
    for cache in root.rglob("__pycache__"):
        shutil.copytree(cache, out / cache.relative_to(root), dirs_exist_ok=True)
"""


# Its tags and containers are its own, so it runs beside the file's other
# cases on a worker of its own rather than after them.
@pytest.mark.xdist_group("jobs_packages_two_architectures")
def test_documented_lock_installs_on_both_jobs_architectures(
    subprocess: ModuleType, project: Path, base: str, tmp_path: Path
) -> None:
    from metrics_book.checks.python_packages import compile_command

    (project / "pipelines/requirements.in").write_text("keyring==25.6.0\n")
    compiled = subprocess.run(
        ["sh", "-c", compile_command()],
        cwd=project,
        text=True,
        capture_output=True,
        check=False,
    )
    assert compiled.returncode == 0, compiled.stdout + compiled.stderr
    (project / "pipelines/probe/__init__.py").write_text(
        "def source():\n"
        "    import sys, keyring\n"
        "    from importlib.metadata import distribution\n"
        "    from packaging.requirements import Requirement\n"
        "    from metrics_book.checks.python_packages import PYTHON_VERSION\n"
        "    version = tuple(map(int, PYTHON_VERSION.read_text().split('.')))\n"
        "    assert version == sys.version_info[:2]\n"
        "    pending, visited = ['keyring'], set()\n"
        "    while pending:\n"
        "        name = pending.pop()\n"
        "        if name in visited: continue\n"
        "        visited.add(name)\n"
        "        for text in distribution(name).requires or []:\n"
        "            requirement = Requirement(text)\n"
        "            marker = requirement.marker\n"
        "            if marker and not marker.evaluate({'extra': ''}): continue\n"
        "            installed = distribution(requirement.name)\n"
        "            assert installed.version in requirement.specifier\n"
        "            pending.append(requirement.name)\n"
        "    print('complete Linux dependency closure')\n"
        "    raise SystemExit(0)\n"
    )

    # The host's architecture uses the core every other test shares. The other
    # one is built here from the same Dockerfile under emulation, without the
    # report browser and the venv's bytecode: the lock's install and the
    # load child use neither, and they were most of its translated CPU.
    native = successful("image", "inspect", "--format={{.Architecture}}", base)
    native = native.strip()

    (tmp_path / "bytecode").mkdir()
    (tmp_path / "bytecode/Dockerfile").write_text(NATIVE_BYTECODE)
    (tmp_path / "bytecode/compile.py").write_text(COMPILE)

    def install(architecture: str) -> str:
        image, platform = f"{PREFIX}:{architecture}", f"linux/{architecture}"
        core = base if architecture == native else f"{PREFIX}:{architecture}-core"
        source = f"{PREFIX}:{architecture}-source"
        try:
            if core != base:
                successful(
                    "build",
                    "--memory=512m",
                    "--platform",
                    platform,
                    "--build-arg",
                    "REPORT_BROWSER=without",
                    "--build-arg",
                    "COMPILE_BYTECODE=0",
                    "-f",
                    "stack/runner/Dockerfile",
                    "-t",
                    source,
                    ".",
                )
                successful(
                    "build",
                    "--platform",
                    platform,
                    "--build-arg",
                    f"NATIVE={base}",
                    "--build-arg",
                    f"FOREIGN={source}",
                    "-t",
                    core,
                    str(tmp_path / "bytecode"),
                )
            successful(
                "build",
                "--memory=512m",
                "--platform",
                platform,
                "-f",
                str(REPOSITORY / "stack/project/jobs.Dockerfile"),
                "--build-arg",
                f"BASE_IMAGE={core}",
                # The dbt packages stage runs on the build host's platform.
                "--build-arg",
                f"DBT_PACKAGES_IMAGE={base}",
                "-t",
                image,
                str(project),
            )
            built = successful(
                "image", "inspect", "--format", "{{.Architecture}}", image
            ).strip()
            assert built == architecture, (image, built)
            return run(
                image,
                "from pathlib import Path; "
                "from metrics_book_runner.jobs.load import load_in_child; "
                "load_in_child('probe', Path('/project'), Path('/tmp/report.json'))",
                stem=f"{PREFIX}-{architecture}",
            )
        finally:
            for tag in (image, core, source) if core != base else (image,):
                if docker("image", "inspect", tag).returncode == 0:
                    successful("image", "rm", tag)

    # The two architectures build side by side: the emulated one takes
    # minutes, and the native one fits inside it.
    architectures = ("arm64", "amd64")
    assert native in architectures, native
    with ThreadPoolExecutor(max_workers=len(architectures)) as pool:
        outputs = dict(
            zip(architectures, pool.map(install, architectures), strict=True)
        )
    for architecture, output in outputs.items():
        assert "complete Linux dependency closure" in output, (architecture, output)


def test_pip_receives_a_private_canonical_file(project: Path, traced_base: str) -> None:
    (project / "pipelines/requirements.lock").write_bytes(
        (
            "# coding: ascii\r\n# approved wheel\r\nboltons==24.0.0 \\\r\n"
            f"    --hash=sha256:{HASH}\r\n    # via requirements.in\r\n"
        ).encode()
    )
    image = f"{PREFIX}:canonical"
    try:
        result = docker(
            "build",
            "--memory=512m",
            "--progress=plain",
            "--no-cache",
            "-f",
            str(REPOSITORY / "stack/project/jobs.Dockerfile"),
            "--build-arg",
            f"BASE_IMAGE={traced_base}",
            "--build-arg",
            f"DBT_PACKAGES_IMAGE={traced_base}",
            "-t",
            image,
            str(project),
        )
        assert result.returncode == 0, result.stdout + result.stderr
        trace = next(
            line
            for line in (result.stdout + result.stderr).splitlines()
            if "PIP_STARTED [" in line
        )
        assert "--only-binary" in trace and ":all:" in trace
        assert trace.count("--index-url") == 1 and "https://pypi.org/simple" in trace
        assert "/tmp/mb_requirements." in trace
        assert "/project/pipelines/requirements.lock" not in trace
    finally:
        if docker("image", "inspect", image).returncode == 0:
            successful("image", "rm", image)


@pytest.mark.parametrize("kind", ["symlink", "directory", "bad_byte"])
def test_non_file_locks_stop_before_pip(
    project: Path, traced_base: str, kind: str
) -> None:
    path = project / "pipelines/requirements.lock"
    if kind == "symlink":
        target = project.parent / "private"
        target.write_text("never echo this invented private target")
        path.symlink_to(target)
    elif kind == "directory":
        path.mkdir()
    else:
        path.write_bytes(b"\xff")
    image = f"{PREFIX}:non-file"
    result = docker(
        "build",
        "--network=none",
        "--memory=512m",
        "--progress=plain",
        "-f",
        str(REPOSITORY / "stack/project/jobs.Dockerfile"),
        "--build-arg",
        f"BASE_IMAGE={traced_base}",
        "--build-arg",
        f"DBT_PACKAGES_IMAGE={traced_base}",
        "-t",
        image,
        str(project),
    )
    try:
        output = result.stdout + result.stderr
        assert result.returncode != 0
        assert '"code": "python_packages.unreadable"' in output
        assert "PIP_STARTED" not in output
        assert "never echo" not in output
    finally:
        if docker("image", "inspect", image).returncode == 0:
            successful("image", "rm", image)


@pytest.mark.parametrize(
    "content",
    [
        b"boltons==24.0.0+x.whl --hash=sha256:" + b"a" * 64 + b"\n",
        b"p==1.0+x.tar.gz --hash=sha256:" + b"a" * 64 + b"\n",
        b"outside-1-1==1.0+x-py3-none-any.whl --hash=sha256:" + b"a" * 64 + b"\n",
        b"--find-links /project\n",
        b"boltons==24.0.0 --hash=sha512:" + b"a" * 128 + b"\n",
        b"\xef\xbb\xbf# comment\n",
        b"# nul\x00\n",
        b"# cr\r",
    ],
)
def test_additional_forms_stop_before_pip(
    project: Path, traced_base: str, content: bytes
) -> None:
    test_bad_lock_stops_before_pip(project, traced_base, content)


@pytest.mark.parametrize(
    "filename", ["stack.yml", "warehouse_drops.yml", "secrets.yml"]
)
def test_copy_file_directories_cannot_plant_project_files(
    project: Path, traced_base: str, filename: str
) -> None:
    path = project / filename
    path.unlink(missing_ok=True)
    (path / "secret_names").mkdir(parents=True)
    (path / "secret_names/jobs").write_text("INVENTED_UNAPPROVED_NAME\n")
    (path / "python_packages").mkdir()
    (path / "python_packages/boltons.py").write_text("raise RuntimeError('planted')\n")
    image = f"{PREFIX}:directory-copy"
    try:
        result = docker(
            "build",
            "--memory=512m",
            "--network=none",
            "--progress=plain",
            "-f",
            str(REPOSITORY / "stack/project/jobs.Dockerfile"),
            "--build-arg",
            f"BASE_IMAGE={traced_base}",
            "--build-arg",
            f"DBT_PACKAGES_IMAGE={traced_base}",
            "-t",
            image,
            str(project),
        )
        output = result.stdout + result.stderr
        assert result.returncode != 0
        assert "project.input_type" in output
        assert "PIP_STARTED" not in output
    finally:
        if docker("image", "inspect", image).returncode == 0:
            successful("image", "rm", image)


@pytest.mark.parametrize("kind", ["directory", "symlink"])
@pytest.mark.parametrize("has_lock", [False, True])
def test_existing_package_target_is_refused(
    project: Path, traced_base: str, kind: str, has_lock: bool, tmp_path: Path
) -> None:
    parent, image = f"{PREFIX}:planted-base", f"{PREFIX}:planted-target"
    planted = tmp_path / "planted"
    planted.mkdir()
    command = (
        "mkdir /project/python_packages"
        if kind == "directory"
        else "ln -s /app/.venv/lib/python3.13/site-packages /project/python_packages"
    )
    (planted / "Dockerfile").write_text(
        f"FROM {traced_base}\nUSER root\nRUN mkdir -p /project && {command}\n"
        "USER 1000:1000\n"
    )
    if has_lock:
        (project / "pipelines/requirements.lock").write_text(
            f"boltons==24.0.0 --hash=sha256:{HASH}\n"
        )
    try:
        successful("build", "--memory=512m", "-t", parent, str(planted))
        result = build(project, parent, image)
        output = result.stdout + result.stderr
        assert result.returncode != 0
        assert "python_packages.target_exists" in output
        assert "PIP_STARTED" not in output
    finally:
        for tag in (image, parent):
            if docker("image", "inspect", tag).returncode == 0:
                successful("image", "rm", tag)


@pytest.fixture(scope="module")
def pip_trace(traced_base: str, tmp_path_factory: pytest.TempPathFactory) -> str:
    root = tmp_path_factory.mktemp("pip-directory")
    parent, image = f"{PREFIX}:directory-base", f"{PREFIX}:pip-flags"
    (root / "Dockerfile").write_text(
        f"FROM {traced_base}\nUSER root\n"
        'RUN sed -i \'s/print("PIP_STARTED"/'
        'print("PIP_DIRECTORY", __import__("os").getcwd(), '
        '__import__("os").listdir("."), flush=True); print("PIP_STARTED"/\' '
        "/usr/local/lib/python3.13/site-packages/sitecustomize.py\nUSER 1000:1000\n"
    )
    project = testkit.project(root / "project", "flag_probe")
    (project / "transform/dbt_project.yml").unlink()
    (project / "pipelines/requirements.lock").write_text(
        f"boltons==24.0.0 --hash=sha256:{HASH}\n"
    )
    try:
        successful("build", "--memory=512m", "-t", parent, str(root))
        result = docker(
            "build",
            "--memory=512m",
            "--progress=plain",
            "--no-cache",
            "-f",
            str(REPOSITORY / "stack/project/jobs.Dockerfile"),
            "--build-arg",
            f"BASE_IMAGE={parent}",
            "--build-arg",
            f"DBT_PACKAGES_IMAGE={parent}",
            "-t",
            image,
            str(project),
        )
        assert result.returncode == 0, result.stdout + result.stderr
        return result.stdout + result.stderr
    finally:
        for tag in (image, parent):
            if docker("image", "inspect", tag).returncode == 0:
                successful("image", "rm", tag)


@pytest.mark.parametrize("flag", ["--no-deps", "--require-hashes", "--isolated"])
def test_pip_security_flags_are_required(pip_trace: str, flag: str) -> None:
    import ast

    trace = next(line for line in pip_trace.splitlines() if "PIP_STARTED [" in line)
    argv = ast.literal_eval(trace.split("PIP_STARTED ", 1)[1])
    assert flag in argv


def test_pip_uses_an_empty_temporary_directory(pip_trace: str) -> None:
    trace = next(line for line in pip_trace.splitlines() if "PIP_DIRECTORY /" in line)
    assert "PIP_DIRECTORY /tmp/mb_pip." in trace
    assert trace.endswith(" []")


def test_no_lock_build_works_without_the_package_parser(
    project: Path, base: str, tmp_path: Path
) -> None:
    parent, image = f"{PREFIX}:older-base", f"{PREFIX}:older-project"
    root = tmp_path / "older-base"
    root.mkdir()
    (root / "Dockerfile").write_text(
        f"FROM {base}\nUSER root\n"
        "RUN /app/.venv/bin/python3 -I -c 'from pathlib import Path; "
        "import metrics_book.checks.python_packages as parser; "
        "Path(parser.__file__).unlink()'\n"
        "RUN /app/.venv/bin/python3 -I -c 'import importlib.util; "
        'assert importlib.util.find_spec("metrics_book.checks.python_packages") '
        "is None'\n"
        "USER 1000:1000\n"
    )
    try:
        successful("build", "--memory=512m", "--network=none", "-t", parent, str(root))
        result = build(project, parent, image)
        assert result.returncode == 0, result.stdout + result.stderr
        run(
            image,
            "from pathlib import Path; "
            "assert not Path('/project/python_packages').exists()",
        )
    finally:
        for tag in (image, parent):
            if docker("image", "inspect", tag).returncode == 0:
                successful("image", "rm", tag)
