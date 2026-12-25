import fcntl
import io
import json
import os
import shutil
import subprocess
import tarfile
import zipfile
from collections.abc import Callable, Iterator
from contextlib import ExitStack
from functools import partial
from hashlib import sha256
from pathlib import Path
from typing import Any
from uuid import uuid4

import pytest
import testkit
from agent_evals.images import eval_image as eval_image
from anfra_answers_support import canned_answers
from cli_support import (
    DBT_OUTPUTS,
    LEFTOVERS,
    FakeRunner,
    Repository,
    Shipped,
    assert_result,
    copy_core_checkout,
    dev_namespace,
    docker,
    remove_images,
    resource_prefix,
    semgrep_scan_path,
    sweep_core_checkouts,
    under,
)
from docker_test_support import docker_deselected, record_resource
from testkit import anfra
from testkit.projects import IDENTITY
from typer.testing import CliRunner, Result

from metrics_book.agent_evals.harness import evaluate as evaluate_solution
from metrics_book.assets.public_documents import PUBLIC_DOCUMENTS
from metrics_book.checks import registry, semgrep_rules
from metrics_book.cli import app
from metrics_book.dbt_rules.harness import dev_harness
from metrics_book.dev.images import base_images
from metrics_book.skills.upstream import Upstream
from metrics_book.templates import library

EXPENSIVE_MODULE_FIXTURES = (
    "broken",
    "too_long",
    "layout",
    "schemas",
    "compiled",
    "golden",
    "fresh_checks",
    "sample_drop_server",
    "sample_project_snapshot",
    "agreeing_type_findings",
    "differing_type_findings",
    "type_suggestion_findings",
    "sql_builder_reports",
    "fstring_context_reports",
    "repaired_check_results",
    # apps/cli/tests/dbt_rules: one dbt run serves every case of a module.
    "built",
    "clean_run",
    "excepted_filler_findings",
    "failing_run",
    "house_findings",
    "naming_project",
    "refusals",
    "unlisted",
)


@pytest.fixture
def evaluate(docker_engine: None) -> Callable[..., tuple[dict[str, Any], Path]]:
    return evaluate_solution


@pytest.fixture(scope="session", autouse=True)
def session_git_identity() -> Iterator[None]:
    with pytest.MonkeyPatch.context() as patch:
        patch.setenv("GIT_CONFIG_GLOBAL", os.devnull)
        patch.setenv("GIT_CONFIG_NOSYSTEM", "1")
        for variable, value in IDENTITY.items():
            patch.setenv(variable, value)
        yield


@pytest.fixture(scope="session", autouse=True)
def ducklake_extension() -> Iterator[None]:
    """The pinned DuckLake extension from the testkit's cache, so no test fetches
    it (docs/specs/2026-12-09-ducklake-marts.md, D9)."""
    from testkit import ducklake

    with pytest.MonkeyPatch.context() as patch:
        patch.setenv("MB_DUCKDB_EXTENSION_DIR", str(ducklake.extension_directory()))
        yield


@pytest.fixture
def isolated_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(
        "DOCKER_CONFIG", os.environ.get("DOCKER_CONFIG", str(Path.home() / ".docker"))
    )
    monkeypatch.setenv("HOME", str(tmp_path))


@pytest.fixture
def local_semgrep_cache(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, isolated_home: None
) -> None:
    source = tmp_path / "source.tar.gz"
    prefix = "python.lang.security.audit.insecure-file-permissions"
    content = (
        b"rules: [{id: insecure-file-permissions, languages: [python], message: test,"
        b"severity: ERROR, pattern: 'os.chmod(..., 0o777)'}]"
    )
    with tarfile.open(source, "w:gz") as tar:
        info = tarfile.TarInfo("repo/" + prefix.replace(".", "/") + ".yml")
        info.size = len(content)
        tar.addfile(info, io.BytesIO(content))
    pin = tmp_path / "pin.json"
    locked: dict[str, object] = dict(
        commit="a" * 40, sha256=sha256(source.read_bytes()).hexdigest()
    )
    locked["packs"] = {"p/python": [prefix + ".insecure-file-permissions"]}
    pin.write_text(json.dumps(locked))
    monkeypatch.setattr(
        semgrep_rules,
        "prepare_rules",
        partial(semgrep_rules.prepare_rules, pin=pin, cache=tmp_path),
    )


def pytest_configure(config: pytest.Config) -> None:
    os.environ["MB_CLI_RUN_ID"] = os.environ["MB_TEST_DOCKER_RUN_ID"]
    os.environ.setdefault("MB_CLI_RUN_PID", str(os.getpid()))
    config.addinivalue_line(
        "markers", "network: requires codeload.github.com and Docker"
    )


def pytest_sessionstart(session: pytest.Session) -> None:
    config = session.config
    if (
        not hasattr(config, "workerinput")
        and not config.option.collectonly
        and not docker_deselected(config)
    ):
        sweep_core_checkouts(
            Path(__file__).resolve().parents[3] / ".metrics_book/state"
        )


def pytest_sessionfinish(session: pytest.Session, exitstatus: int) -> None:
    """Remove run-scoped state once, after every xdist worker has exited."""
    if hasattr(session.config, "workerinput"):
        return
    run_id = os.environ["MB_CLI_RUN_ID"]
    repo_root = Path(__file__).resolve().parents[3]
    state = repo_root / ".metrics_book/state"
    dependencies = state / f"cli-deps-{run_id}"
    if dependencies.is_dir() and not dependencies.is_symlink():
        shutil.rmtree(dependencies)
    bootstrap = state / f"bootstrap-{run_id}"
    if bootstrap.is_dir() and not bootstrap.is_symlink():
        shutil.rmtree(bootstrap)
    cache_prefix = f"mb-{repo_root.name}-"
    for cache in state.glob(f"{cache_prefix}*-{run_id}-semgrep*"):
        if cache.is_dir() and not cache.is_symlink():
            shutil.rmtree(cache)
    marker = state / f"cli-harness-{run_id}.used"
    if marker.exists():
        result = subprocess.run(
            [
                "node",
                "--import",
                "tsx",
                "--input-type=module",
                "-e",
                "import { removeHarnessDatabase } from './test/database.ts'; "
                "await removeHarnessDatabase(process.env.MB_CLI_RUN_ID);",
            ],
            cwd=repo_root / "apps/api",
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode:
            raise RuntimeError(
                "Could not remove the CLI harness database template: "
                + result.stderr[-2000:]
            )
        marker.unlink()


@pytest.fixture(scope="session")
def repo_root() -> Path:
    return Path(__file__).resolve().parents[3]


@pytest.fixture(scope="session")
def build_core_checkout(docker_engine: None, repo_root: Path) -> Iterator[Path]:
    worker = os.environ.get("PYTEST_XDIST_WORKER", "main")
    root = (
        repo_root
        / ".metrics_book/state"
        / f"cli-core-{os.environ['MB_CLI_RUN_ID']}-{worker}"
    )
    from metrics_book.dev.identity import derive_dev_identity

    tag = derive_dev_identity(root, namespace="").project_name
    for image in (f"metrics-book-api:{tag}", f"metrics-book-jobs:{tag}"):
        record_resource("image", image)
    root.mkdir(parents=True, exist_ok=True)
    (root / "owner.pid").write_text(os.environ["MB_CLI_RUN_PID"])
    try:
        copy_core_checkout(repo_root, root)
        yield root
    finally:
        remove_images(f"metrics-book-api:{tag}", f"metrics-book-jobs:{tag}")
        shutil.rmtree(root)


@pytest.fixture(scope="session")
def hub_packages(repo_root: Path) -> Path:
    state = (
        repo_root / ".metrics_book/state" / ("cli-deps-" + os.environ["MB_CLI_RUN_ID"])
    )
    state.mkdir(parents=True, exist_ok=True)
    with (state / "deps.lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        transform = state / "project/transform"
        if not (state / "ready").exists():
            testkit.project(state / "project", "cli_deps", template="ecommerce")
            with dev_harness(transform):
                pass
            (state / "ready").touch()
    return transform


@pytest.fixture
def fake_runner() -> FakeRunner:
    return FakeRunner()


@pytest.fixture
def repository(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Repository:
    """A repository with one commit on main, which is also the working directory."""
    repository = Repository(tmp_path)
    repository.write("README.md")
    repository.commit("start")
    monkeypatch.chdir(tmp_path)
    return repository


@pytest.fixture
def isolated_registry(monkeypatch: pytest.MonkeyPatch) -> None:
    """Gives a test an empty registry; what it registers is gone for the next test."""
    # Load first: a module that registers on its first import would otherwise do it
    # into the empty registry and never again.
    registry.load_checks()
    monkeypatch.setattr(registry, "_checks", [])


@pytest.fixture(autouse=True)
def git_identity(monkeypatch: pytest.MonkeyPatch) -> None:
    """Git commits as a test identity and reads none of this machine's config."""
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    # Background maintenance races tests that compare every byte of a repository.
    monkeypatch.setenv("GIT_CONFIG_COUNT", "2")
    for index, (name, value) in enumerate(
        (("maintenance.auto", "false"), ("gc.auto", "0"))
    ):
        monkeypatch.setenv(f"GIT_CONFIG_KEY_{index}", name)
        monkeypatch.setenv(f"GIT_CONFIG_VALUE_{index}", value)
    for variable, value in IDENTITY.items():
        monkeypatch.setenv(variable, value)


@pytest.fixture
def no_git_identity(
    monkeypatch: pytest.MonkeyPatch, tmp_path_factory: pytest.TempPathFactory
) -> None:
    """Git has no identity to commit as, like on a machine never set up for it."""
    config = tmp_path_factory.mktemp("git") / "config"
    # Without useConfigOnly, Git makes an identity up from the user and host names.
    config.write_text("[user]\n\tuseConfigOnly = true\n")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(config))
    for variable in (*IDENTITY, "EMAIL"):
        monkeypatch.delenv(variable, raising=False)


@pytest.fixture(autouse=True)
def json_is_one_result(monkeypatch: pytest.MonkeyPatch) -> None:
    """Every command run with --json prints exactly one document of the result
    shape on stdout, whatever the test went on to check. `mb secrets` and
    `--help --json` have their own shapes."""
    invoke = CliRunner.invoke

    def checked(
        self: CliRunner, app: Any, args: Any = None, *rest: Any, **named: Any
    ) -> Any:
        result = invoke(self, app, args, *rest, **named)
        if (
            isinstance(args, list)
            and "--json" in args
            and "--help" not in args
            and args[0] != "secrets"
            and result.stdout
        ):
            assert_result(json.loads(result.stdout))
        return result

    monkeypatch.setattr(CliRunner, "invoke", checked)


@pytest.hookimpl(tryfirst=True)
def pytest_collection_modifyitems(items: list[pytest.Item]) -> None:
    # Keep built images, compiler work and scan results together.
    # Independent dbt projects still run on separate workers.
    grouped = {
        "project_images_security_test.py",
        "test_container.py",
        "semgrep_paths_security_test.py",
        "anonymous_image_security_test.py",
        "test_installed_project.py",
        "test_cerbos_check.py",
    }
    for item in items:
        if not isinstance(item, pytest.Function):
            continue
        group = item.path.stem if item.path.name in grouped else None
        for name in EXPENSIVE_MODULE_FIXTURES:
            if name not in item.fixturenames:
                continue
            definitions = item.session._fixturemanager.getfixturedefs(name, item)
            if definitions and definitions[-1].scope == "module":
                # A parametrized fixture builds once per value, so only items
                # with the same value share it and need the same worker.
                value = getattr(item, "callspec", None)
                parameter = value.params.get(name) if value is not None else None
                group = item.path.stem + (
                    "" if parameter is None else f"_{name}_{parameter}"
                )
                break
        if group is not None:
            item.add_marker(pytest.mark.xdist_group(group))


@pytest.fixture(scope="session")
def tool_container(
    docker_engine: None,
    repo_root: Path,
    tmp_path_factory: pytest.TempPathFactory,
) -> Iterator[Callable[[str], str]]:
    base = tmp_path_factory.getbasetemp().resolve()
    state = repo_root / ".metrics_book/state"
    state.mkdir(parents=True, exist_ok=True)
    scan_state = semgrep_scan_path(repo_root)
    scan_state.mkdir(parents=True, exist_ok=True)
    containers: dict[str, str] = {}
    anfra_image = base_images(repo_root / "stack/compose.yml")["anfra"]
    stack = ExitStack()

    def start(image: str) -> str:
        if image == anfra_image and image not in containers:
            containers[image] = stack.enter_context(
                anfra.tool(image, [base, scan_state], resource_prefix())
            )
        elif image not in containers:
            name = resource_prefix() + "-tool-" + uuid4().hex[:8]
            containers[image] = name
            cerbos = image == base_images(repo_root / "stack/compose.yml")["cerbos"]
            policies = (
                repo_root / "apps/cli/src/metrics_book/assets/project/access/policies"
            )
            docker(
                "run",
                "--detach",
                "--name",
                name,
                "--network",
                "none",
                # As the caller, as mb runs every tool: on a Linux engine root
                # without capabilities cannot read the caller's private temp
                # folders mounted below.
                "--user",
                f"{os.getuid()}:{os.getgid()}",
                "--read-only",
                "--cap-drop=ALL",
                "--security-opt=no-new-privileges",
                "--memory=1g",
                "--cpus=1",
                "--tmpfs",
                "/tmp:exec,size=512m",
                "--tmpfs",
                f"/home/anfra/.anfra:exec,uid={os.getuid()},gid={os.getgid()},size=512m",
                "--volume",
                f"{base}:{base}:ro",
                "--volume",
                f"{scan_state}:{scan_state}:ro",
                "--env",
                "HOME=/tmp",
                "--env",
                "SEMGREP_ENABLE_VERSION_CHECK=0",
                "--entrypoint",
                *(
                    (
                        "/cerbos",
                        "--volume",
                        f"{repo_root / 'stack/cerbos/config.yaml'}:/config.yaml:ro",
                        "--volume",
                        f"{policies}:/config/policies:ro",
                        image,
                        "server",
                        "--config=/config.yaml",
                    )
                    if cerbos
                    else ("/bin/sh", image, "-c", "exec tail -f /dev/null")
                ),
            )
        return containers[image]

    try:
        yield start
    finally:
        try:
            stack.close()
        finally:
            for image, name in containers.items():
                if image != anfra_image:
                    docker("rm", "--force", "--volumes", name)


@pytest.fixture(scope="session")
def anfra_tool(tool_container: Callable[[str], str], repo_root: Path) -> str:
    """The session's idle anfra container, for `docker exec ... anfra`."""
    return tool_container(base_images(repo_root / "stack/compose.yml")["anfra"])


@pytest.fixture(autouse=True)
def worker_stack_namespace(
    request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch
) -> None:
    if request.node.path.name in {
        "compose_preflight_security_test.py",
        "compose_runtime_security_test.py",
        "developer_keys_security_test.py",
        "monitoring_bootstrap_security_test.py",
        "test_monitoring_profile.py",
        "test_preview_start.py",
    }:
        monkeypatch.delenv("MB_DEV_PORT", raising=False)
        monkeypatch.setenv("MB_DEV_NAMESPACE", dev_namespace())


@pytest.fixture(autouse=True)
def machine_independent_budget(monkeypatch: pytest.MonkeyPatch) -> None:
    # mb check's default budget reads this machine; tests plan with a fixed one,
    # larger than any suite's workers. The budget's own tests call runner's.
    from metrics_book.checks.runner import budget_for
    from metrics_book.commands import check

    fixed = budget_for(16, 64 * 1024, 39 * 1024, engine="vm")
    monkeypatch.setattr(check, "default_budget", lambda: fixed)


@pytest.fixture(autouse=True)
def worker_scanner_cache(monkeypatch: pytest.MonkeyPatch, repo_root: Path) -> None:
    prepare = semgrep_rules.prepare_rules
    worker_cache = (
        repo_root
        / ".metrics_book/state"
        / (resource_prefix() + "-" + os.environ["MB_CLI_RUN_ID"] + "-semgrep")
    )

    def scoped(
        pin: Path = semgrep_rules.PIN,
        cache: Path | None = None,
        upstream: Upstream | None = None,
        *,
        core: Path | None = None,
        in_core: bool = False,
    ) -> Path:
        # Replacing a shared cache inode invalidates Docker Desktop's file bind.
        if cache is None and worker_cache.is_relative_to(Path.home()):
            cache = worker_cache
        return prepare(pin, cache, upstream, core=core, in_core=in_core)

    monkeypatch.setattr(semgrep_rules, "prepare_rules", scoped)


@pytest.fixture(scope="session")
def shipped(tmp_path_factory: pytest.TempPathFactory, repo_root: Path) -> Shipped:
    """Builds the wheel and the sdist, as uv build does, from a copy of the checkout.

    The copy holds what a dbt run leaves in a template, and a symlink, so the
    real tree is never written.
    """
    work = tmp_path_factory.mktemp("build")
    ignore = shutil.ignore_patterns("__pycache__", ".venv", ".env*", "*.key", "dist")
    shutil.copytree(repo_root / "apps/cli", work / "apps/cli", ignore=ignore)
    for source in (
        "stack/runner/pyproject.toml",
        *PUBLIC_DOCUMENTS.values(),
    ):
        (work / source).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(repo_root / source, work / source)
    # A source build may still have generated files from an older checkout.
    package = work / "apps/cli/src/metrics_book"
    (package / "remote/openapi.json").write_text("{}\n")
    (package / "assets/changelog.md").write_text("Stale changelog\n")
    templates = work / "templates"
    shutil.copytree(repo_root / "templates", templates, ignore=ignore)
    transform = templates / "ecommerce/transform"
    for name in LEFTOVERS - {".DS_Store"}:
        (transform / name).mkdir(exist_ok=True)
        (transform / name / "left_behind.txt").write_text("x\n")
    (transform / ".DS_Store").write_text("x\n")
    (transform / "linked.sql").symlink_to(templates / "ecommerce/template.yml")
    # Folders an author named like dbt's output, below where dbt writes it, ship.
    for name in DBT_OUTPUTS:
        (transform / "models" / name).mkdir()
        (transform / "models" / name / "authored.sql").write_text("select 1\n")
    # Outside transform/ every reader skips those names, so the wheel does too.
    semantic_logs = templates / "ecommerce/semantic/models/logs"
    semantic_logs.mkdir()
    (semantic_logs / "authored.model.aml").write_text("model authored {}\n")
    (templates / ".DS_Store").write_text("x\n")
    wanted = {
        path.relative_to(templates).as_posix()
        for path in templates.rglob("*")
        if path.is_file()
        and not path.is_symlink()
        and not (LEFTOVERS - DBT_OUTPUTS) & set(path.relative_to(templates).parts)
        and not any(path.is_relative_to(transform / name) for name in DBT_OUTPUTS)
        and not path.is_relative_to(semantic_logs)
    }

    out = work / "dist"
    command = ["uv", "build", "--out-dir", str(out), str(work / "apps/cli")]
    built = subprocess.run(command, capture_output=True, text=True, check=False)
    assert built.returncode == 0, built.stderr[-2000:]
    (wheel,) = out.glob("*.whl")
    (sdist,) = out.glob("*.tar.gz")

    packaged = f"{library.PACKAGED.relative_to(repo_root / 'apps/cli/src').as_posix()}/"
    with zipfile.ZipFile(wheel) as archive:
        in_wheel = archive.namelist()
    with tarfile.open(sdist) as tar:
        in_sdist = [member.name for member in tar.getmembers() if member.isfile()]
    beside_package = f"{in_sdist[0].split('/')[0]}/templates/"
    return Shipped(
        wanted, under(in_wheel, packaged), wheel, under(in_sdist, beside_package)
    )


@pytest.fixture(autouse=True)
def canned_anfra(
    request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch
) -> Iterator[None]:
    if request.node.path.name not in {
        "test_metric_values.py",
        "test_template_semantics.py",
        "test_anfra_entry.py",
    }:
        yield
        return
    with canned_answers(request, monkeypatch):
        yield


@pytest.fixture
def mb_with_containers(docker_engine: None) -> Callable[..., Result]:
    """mb in this process, where fmt and check start their pinned containers."""
    return lambda *arguments: CliRunner().invoke(app, list(arguments))


@pytest.fixture(name="docker")
def docker_command(docker_engine: None) -> Callable[..., str]:
    return docker


@pytest.fixture(scope="session")
def native_restore_image(docker_engine: None) -> str:
    return testkit.core_image("jobs")
