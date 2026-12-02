import os
import shutil
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

import pytest
from docker_test_support import docker_deselected

CORE = Path(__file__).resolve().parents[4]


def selection_directory() -> TemporaryDirectory[str]:
    # Keep generated tests below CORE so pytest loads the root Docker guard conftest.
    state = CORE / ".metrics_book/state"
    state.mkdir(parents=True, exist_ok=True)
    return TemporaryDirectory(dir=state)


def test_docker_selection_follows_transitive_and_autouse_fixtures() -> None:
    with selection_directory() as directory:
        root = Path(directory)
        (root / "test_selection.py").write_text(
            "import pytest, subprocess, sys\nfrom pathlib import Path\n"
            "@pytest.fixture\n"
            "def conditional(docker_engine, engine):\n"
            "    assert engine != 'docker'\n"
            "@pytest.mark.parametrize('engine', ['local', 'docker'])\n"
            "def test_conditional(conditional): pass\n"
            "@pytest.fixture\n"
            "def container(docker_engine):\n"
            "    raise AssertionError('Docker fixture ran')\n"
            "@pytest.fixture\n"
            "def client(container): return container\n"
            "def test_container(client): pass\n"
            "def test_nested():\n"
            "    child = Path(__file__).parent / 'child' / 'test_child.py'\n"
            "    child.parent.mkdir()\n"
            "    child.write_text('def test_local(): pass\\n'\n"
            "                     'def test_docker(docker_engine): pass\\n')\n"
            "    run = [sys.executable, '-m', 'pytest', str(child), '-q']\n"
            "    result = subprocess.run(run, capture_output=True, text=True)\n"
            "    assert result.returncode == 0, result.stdout + result.stderr\n"
            "    assert '1 passed, 1 deselected' in result.stdout, result.stdout\n"
            "    listed = subprocess.run([*run, '--collect-only'],\n"
            "                            capture_output=True, text=True)\n"
            "    assert listed.returncode == 0, listed.stdout + listed.stderr\n"
            "    assert 'test_child.py::test_docker' in listed.stdout, listed.stdout\n"
            "@pytest.mark.parametrize('literal', ['container'])\n"
            "def test_safe(literal): pass\n"
            "@pytest.mark.parametrize('container', ['value'])\n"
            "def test_shadowed(container): assert container == 'value'\n"
            "@pytest.mark.parametrize('container', ['value'], indirect=True)\n"
            "def test_indirect(container): pass\n"
            "@pytest.fixture\n"
            "def plain(): return None\n"
            "@pytest.mark.parametrize('fixture', ['plain', 'container'])\n"
            "def test_dynamic(request, fixture): request.getfixturevalue(fixture)\n"
            "def test_literal(request): request.getfixturevalue('container')\n"
            "@pytest.fixture\n"
            "def literal_client(request): return request.getfixturevalue('container')\n"
            "def test_literal_client(literal_client): pass\n"
            "class TestAutomatic:\n"
            "    @pytest.fixture(autouse=True)\n"
            "    def automatic(self, container): pass\n"
            "    def test_automatic(self): pass\n"
        )
        result = subprocess.run(
            ["uv", "run", "pytest", str(root), "-m", "not docker", "-q"],
            cwd=CORE,
            env={**os.environ, "DOCKER_HOST": "unix:///nonexistent/mb-docker.sock"},
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
        assert result.returncode == 0, result.stdout + result.stderr
        assert "4 passed, 8 deselected" in result.stdout
        assert "listing failed" not in result.stderr


def test_unmarked_docker_call_fails_under_compound_exclusion() -> None:
    assert shutil.which("docker") is not None, (
        "Docker CLI is required for the guard probe"
    )
    with selection_directory() as directory:
        root = Path(directory)
        (root / "test_probe.py").write_text(
            "import os, subprocess, shutil\nfrom pathlib import Path\n"
            "def test_unmarked():\n"
            "    assert os.environ['DOCKER_HOST'].endswith('/docker-disabled.sock')\n"
            "    assert 'DOCKER_CONTEXT' not in os.environ\n"
            "    cleanup_enabled = 'MB_CHECK_DOCKER_RUN_ID' in os.environ\n"
            "    assert not cleanup_enabled\n"
            "    docker = shutil.which('docker')\n"
            "    if docker is None:\n"
            "        raise SystemExit('docker executable is unavailable')\n"
            "    result = subprocess.run([docker, 'info'], timeout=15)\n"
            "    sentinel = Path(__file__).with_name('guard-result')\n"
            "    sentinel.write_text(str(result.returncode))\n"
            "    assert result.returncode != 0\n"
        )
        result = subprocess.run(
            [
                "uv",
                "run",
                "pytest",
                str(root),
                "-m",
                "not docker and not network",
                "-q",
            ],
            cwd=CORE,
            env={
                **os.environ,
                "DOCKER_HOST": "unix:///inherited.sock",
                "DOCKER_CONTEXT": "default",
                "MB_CHECK_DOCKER_RUN_ID": "excluded-check",
            },
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
        sentinel = root / "guard-result"
        assert sentinel.exists(), result.stdout + result.stderr
        assert int(sentinel.read_text()) != 0
        assert result.returncode == 0, result.stdout + result.stderr
        assert "1 passed" in result.stdout


@pytest.mark.parametrize(
    ("expression", "excluded"),
    [
        ("not docker", True),
        ("not docker and not network", True),
        ("network", False),
        ("network or docker", False),
        ("not docker or network", False),
        ("network and not network", True),
        ("not (docker and network)", False),
    ],
)
def test_docker_exclusion_considers_registered_markers(
    pytestconfig: pytest.Config,
    monkeypatch: pytest.MonkeyPatch,
    expression: str,
    excluded: bool,
) -> None:
    monkeypatch.setattr(pytestconfig.option, "markexpr", expression)
    assert docker_deselected(pytestconfig) is excluded


def test_compound_exclusion_leaves_stale_checkout_cleanup_alone() -> None:
    stale = CORE / ".metrics_book/state" / ("cli-core-round2-" + uuid4().hex)
    owner = subprocess.Popen([sys.executable, "-c", "pass"])
    owner.wait(timeout=15)
    stale.mkdir(parents=True)
    (stale / "owner.pid").write_text(str(owner.pid))
    try:
        result = subprocess.run(
            [
                "uv",
                "run",
                "pytest",
                "apps/cli/tests/check/test_docker_selection.py",
                "-m",
                "not docker and not network",
                "-k",
                "no_round2_case_has_this_name",
                "-q",
            ],
            cwd=CORE,
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
            env={**os.environ, "DOCKER_HOST": "unix:///nonexistent/mb-docker.sock"},
        )
        assert result.returncode == 5, result.stdout + result.stderr
        assert stale.exists()
    finally:
        shutil.rmtree(stale)


def test_guard_waits_for_marker_registration() -> None:
    with selection_directory() as directory:
        root = Path(directory)
        (root / "conftest.py").write_text(
            "import os\n"
            "def pytest_configure(config):\n"
            "    config.addinivalue_line('markers', 'network: late registration')\n"
            "def pytest_sessionstart(session):\n"
            "    assert os.environ['DOCKER_HOST'] == 'unix:///nonexistent/mb-docker.sock'\n"
        )
        (root / "test_late.py").write_text(
            "import pytest\n@pytest.mark.network\ndef test_late(docker_engine): pass\n"
        )
        result = subprocess.run(
            ["uv", "run", "pytest", str(root), "-m", "network", "--collect-only", "-q"],
            cwd=CORE,
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
            env={**os.environ, "DOCKER_HOST": "unix:///nonexistent/mb-docker.sock"},
        )
        assert result.returncode == 0, result.stdout + result.stderr
        assert "1 test collected" in result.stdout


def test_root_network_selection_keeps_docker_available() -> None:
    with selection_directory() as directory:
        root = Path(directory)
        (root / "conftest.py").write_text(
            "import os\n"
            "def pytest_sessionstart(session):\n"
            "    assert os.environ['DOCKER_HOST'] == 'unix:///inherited.sock'\n"
        )
        (root / "test_network.py").write_text(
            "import pytest\n@pytest.mark.network\n"
            "def test_network(docker_engine): pass\n"
        )
        result = subprocess.run(
            ["uv", "run", "pytest", str(root), "-m", "network", "--collect-only", "-q"],
            cwd=CORE,
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
            env={**os.environ, "DOCKER_HOST": "unix:///inherited.sock"},
        )
        assert result.returncode == 0, result.stdout + result.stderr
        assert "1 test collected" in result.stdout


@pytest.mark.parametrize(
    ("path", "case", "count"),
    [
        (
            "check/preview_attributes_security_test.py",
            "test_role_policy_attributes_cannot_narrow_preview",
            11,
        ),
        ("agent_evals/verdict_security_test.py", "test_daemon_cannot_forge_local", 4),
    ],
)
def test_security_local_cases_remain_selected(path: str, case: str, count: int) -> None:
    path = "apps/cli/tests/" + path
    result = subprocess.run(
        [
            "uv",
            "run",
            "pytest",
            f"{path}::{case}",
            "-m",
            "not docker",
            "--collect-only",
            "-q",
        ],
        cwd=CORE,
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    selected = [
        line for line in result.stdout.splitlines() if line.startswith(path + "::")
    ]
    assert len(selected) == count, result.stdout
    assert all(line.split("[", 1)[0] == f"{path}::{case}" for line in selected), (
        result.stdout
    )


def test_selection_directory_creates_fresh_state(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(sys.modules[__name__], "CORE", tmp_path)
    assert not (tmp_path / ".metrics_book/state").exists()
    with selection_directory() as directory:
        root = Path(directory)
        assert root.is_dir()
        assert root.parent == tmp_path / ".metrics_book/state"
    assert not root.exists()
