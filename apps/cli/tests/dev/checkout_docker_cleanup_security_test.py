import fcntl
import json
import os
import runpy
import subprocess
import sys
import time
from collections.abc import Iterator
from hashlib import sha256
from pathlib import Path
from types import ModuleType, SimpleNamespace
from uuid import uuid4

import pytest
from docker_test_support import ROOT, docker_output, remove_image_tags

from metrics_book.checks.test_images import _prefix, ensure_image, image_tag
from metrics_book.dev import test_resources
from metrics_book.dev.test_resources import (
    CHECK_RUN,
    CHECKOUT,
    OWNER,
    RUN,
    cleanup_resources,
    compose_ownership,
    resource_labels,
)


def test_workers_keep_the_session_owner(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(os, "environ", os.environ.copy())
    hooks = runpy.run_path(str(ROOT / "conftest.py"))
    controller = pytest.Config.fromdictargs({"pyargs": True}, [])
    hooks["pytest_configure"](controller)
    owner = os.environ["MB_TEST_DOCKER_OWNER"]
    node = SimpleNamespace(config=controller, workerinput={})
    hooks["pytest_configure_node"](node)
    worker = pytest.Config.fromdictargs({"pyargs": True}, [])
    worker.workerinput = node.workerinput
    monkeypatch.setattr(os, "getpid", lambda: int(owner) + 1)
    hooks["pytest_configure"](worker)
    assert os.environ["MB_TEST_DOCKER_OWNER"] == owner
    assert os.environ["MB_TEST_DOCKER_RUN_ID"] == node.workerinput["docker_run_id"]


def test_checkout_requires_a_run_id(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MB_TEST_DOCKER_CHECKOUT", str(ROOT))
    monkeypatch.delenv("MB_TEST_DOCKER_RUN_ID")
    with pytest.raises(
        ValueError, match=r"MB_TEST_DOCKER_CHECKOUT.*MB_TEST_DOCKER_RUN_ID"
    ):
        resource_labels()


def test_checkout_requires_an_owner(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MB_TEST_DOCKER_CHECKOUT", str(ROOT))
    monkeypatch.setenv("MB_TEST_DOCKER_RUN_ID", "proof")
    monkeypatch.delenv("MB_TEST_DOCKER_OWNER")
    with pytest.raises(
        ValueError, match=r"MB_TEST_DOCKER_CHECKOUT.*MB_TEST_DOCKER_OWNER"
    ):
        resource_labels()


@pytest.mark.parametrize(
    ("kind", "identifier", "lookup"),
    [("network", "a" * 64, "id"), ("volume", "mb_proof_volume", "name")],
)
@pytest.mark.parametrize("failed", ["inspect", "rm"])
@pytest.mark.parametrize("finished", [True, False])
def test_failed_removal_reports_only_what_docker_still_lists(
    kind: str,
    identifier: str,
    lookup: str,
    failed: str,
    finished: bool,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    def execute(*arguments: str) -> str:
        if arguments[1] == failed:
            if failed == "inspect":
                raise subprocess.CalledProcessError(1, arguments)
            raise subprocess.TimeoutExpired(arguments, 10)
        if arguments[1] == "ls":
            looked_up = f"--filter={lookup}={identifier}" in arguments
            listed = arguments[0] == kind and (not looked_up or not finished)
            # A prefix or substring match must not count as the object itself.
            return identifier if listed else identifier + "b" if looked_up else ""
        return json.dumps({CHECKOUT: str(tmp_path), RUN: "proof", OWNER: "1"})

    monkeypatch.setattr(test_resources.shutil, "which", lambda _: "docker")
    monkeypatch.setattr(test_resources, "_docker", execute)
    kept = cleanup_resources(tmp_path, "proof")
    assert kept == (() if finished else (f"{kind} {identifier}",))
    assert ("Kept" in capsys.readouterr().err) is not finished


def test_busy_cleanup_lock_is_kept_after_a_bounded_wait(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    def execute(*arguments: str) -> str:
        raise AssertionError(arguments)

    monkeypatch.setattr(test_resources.shutil, "which", lambda _: "docker")
    monkeypatch.setattr(test_resources, "_docker", execute)
    monkeypatch.setattr(test_resources, "LOCK_WAIT_SECONDS", 0.3)
    lock_path = tmp_path / ".metrics_book/state/docker-cleanup.lock"
    lock_path.parent.mkdir(parents=True)
    with lock_path.open("a") as held:
        fcntl.flock(held, fcntl.LOCK_EX)
        assert cleanup_resources(tmp_path, "proof") == (
            "Docker objects: cleanup lock busy",
        )
    assert capsys.readouterr().err == "Kept Docker objects: cleanup lock busy\n"


def test_cleanup_requests_full_ids(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[tuple[str, ...]] = []
    identifier = "a" * 64

    def execute(*arguments: str) -> str:
        calls.append(arguments)
        if arguments[1] == "ls":
            return identifier if arguments[0] == "network" else ""
        if arguments[1] == "inspect":
            return json.dumps({CHECKOUT: str(tmp_path), RUN: "proof", OWNER: "1"})
        return ""

    monkeypatch.setattr(test_resources.shutil, "which", lambda _: "docker")
    monkeypatch.setattr(test_resources, "_docker", execute)
    cleanup_resources(tmp_path, "proof")
    assert all(
        ("--no-trunc" in call) == (call[0] != "volume")
        for call in calls
        if call[1] == "ls"
    )
    assert ("network", "rm", identifier) in calls


@pytest.mark.parametrize("stage", ["mkdir", "open", "listing", "inspect"])
def test_cleanup_io_failures_are_reported(
    stage: str,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    def fail(command: Path | list[str], *arguments: object, **options: object) -> str:
        if stage in {"mkdir", "open"}:
            raise OSError("unavailable")
        assert isinstance(command, list)
        assert options.get("timeout") == 10
        if stage == "inspect" and "ls" in command:
            return "gone" if command[1] == "network" else ""
        raise subprocess.TimeoutExpired(command, 10)

    monkeypatch.setattr(test_resources.shutil, "which", lambda _: "docker")
    if stage in {"mkdir", "open"}:
        monkeypatch.setattr(Path, stage, fail)
    else:
        monkeypatch.setattr(test_resources.subprocess, "check_output", fail)
    cleanup_resources(tmp_path, "proof")
    errors = capsys.readouterr().err.splitlines()
    assert len(errors) == (3 if stage == "listing" else 1)
    assert all(line.startswith("Kept ") for line in errors)


def test_inherited_run_labels_do_not_authorize_container_removal(
    subprocess: ModuleType,
    tmp_path: Path,
) -> None:
    child = subprocess.Popen([sys.executable, "-c", "pass"])
    child.wait(timeout=10)
    run = uuid4().hex
    name = f"mb_{ROOT.name}_inherited_{run}"
    image = name + ":proof"
    try:
        subprocess.run(
            ["docker", "build", "-q", "-t", image, "-"],
            input=(
                f'FROM scratch\nLABEL {CHECKOUT}="{tmp_path}" '
                f"{RUN}={run} {OWNER}={child.pid}\n"
            ),
            capture_output=True,
            text=True,
            check=True,
        )
        docker_output(
            "create",
            f"--name={name}",
            "--pids-limit=512",
            "--init",
            "--network=none",
            image,
            "/unused",
        )
        for run_id in (None, run):
            cleanup_resources(tmp_path, run_id)
            assert exists("container", name)
    finally:
        if exists("container", name):
            docker_output("container", "rm", "--force", "--volumes", name)
        if exists("image", image):
            docker_output("image", "rm", image)


def test_busy_volume_is_kept_and_other_objects_are_still_removed(
    tmp_path: Path, proof_image: str, capsys: pytest.CaptureFixture[str]
) -> None:
    run = uuid4().hex
    name = f"mb_{ROOT.name}_busy_{run}"
    volumes = [name + "_busy", name + "_free"]
    try:
        for volume in volumes:
            docker_output(
                "volume",
                "create",
                f"--label={CHECKOUT}={tmp_path}",
                f"--label={RUN}={run}",
                f"--label={OWNER}={os.getpid()}",
                volume,
            )
        docker_output(
            "create",
            f"--name={name}",
            "--pids-limit=512",
            "--init",
            "--network=none",
            f"--mount=type=volume,src={volumes[0]},dst=/proof",
            proof_image,
            "/unused",
        )
        cleanup_resources(tmp_path, run)
        assert exists("volume", volumes[0])
        assert not exists("volume", volumes[1])
        assert f"Kept volume {volumes[0]}: cleanup failed" in capsys.readouterr().err
    finally:
        if exists("container", name):
            docker_output("container", "rm", "--force", "--volumes", name)
        for volume in volumes:
            if exists("volume", volume):
                docker_output("volume", "rm", volume)


def test_session_reports_a_leak_before_removing_it(
    subprocess: ModuleType, tmp_path: Path
) -> None:
    # A private copy makes the session's checkout identity disposable too.
    name = f"mb_{ROOT.name}_leak_{uuid4().hex}"
    (tmp_path / "conftest.py").write_text((ROOT / "conftest.py").read_text())
    (tmp_path / "pytest.ini").write_text("[pytest]\n")
    (tmp_path / "test_leak.py").write_text("""
import os
import subprocess
def test_leak():
    name = os.environ["MB_TEST_PROOF_VOLUME"]
    from metrics_book.dev.test_resources import owned_arguments
    subprocess.run(["docker", *owned_arguments(("volume", "create", name))], check=True)
""")
    try:
        result = subprocess.run(
            [sys.executable, "-m", "pytest", "-s", "-q", str(tmp_path)],
            env={**os.environ, "MB_TEST_PROOF_VOLUME": name},
            capture_output=True,
            text=True,
            check=False,
        )
        assert result.returncode == 1, result.stdout + result.stderr
        assert "Docker run leaked objects:" in result.stdout
        assert not exists("volume", name)
    finally:
        if exists("volume", name):
            docker_output("volume", "rm", name)


def exists(kind: str, name: str) -> bool:
    field = "Id" if kind == "image" else "Name"
    found = subprocess.run(
        ["docker", kind, "inspect", f"--format={{{{.{field}}}}}", name],
        capture_output=True,
        check=False,
    )
    return found.returncode == 0


@pytest.fixture(scope="module")
def proof_image(docker_engine: None) -> Iterator[str]:
    # Containers inherit image labels, so the proof ID is not an ownership run.
    run = uuid4().hex
    image = f"mb_{ROOT.name}_cleanup:{run}"
    subprocess.run(
        ["docker", "build", "-q", "-t", image, "-"],
        input=f"FROM scratch\nLABEL org.metrics-book.test-proof={run}\n",
        capture_output=True,
        text=True,
        check=True,
    )
    yield image
    docker_output("image", "rm", image)


@pytest.mark.parametrize("teardown", [False, True])
def test_checkout_cleanup_removes_only_owned_objects(
    teardown: bool, proof_image: str, tmp_path: Path
) -> None:
    child = subprocess.Popen([sys.executable, "-c", "pass"])
    child.wait(timeout=10)
    run = uuid4().hex
    session = os.environ["MB_TEST_DOCKER_RUN_ID"]
    foreign_checkout = tmp_path / "foreign"
    foreign_checkout.mkdir()
    names: dict[tuple[str, str], str] = {}
    try:
        cases = (
            "dead",
            "live",
            "foreign",
            "unlabelled",
            "incomplete",
            "missing_owner",
            "invalid_owner",
            "other_run",
        )
        for case in cases:
            labels = resource_labels()
            labels["org.metrics-book.test-checkout"] = str(tmp_path)
            labels["org.metrics-book.test-run"] = run
            labels["org.metrics-book.test-owner"] = str(child.pid)
            if case == "live":
                labels["org.metrics-book.test-owner"] = str(os.getpid())
                labels["org.metrics-book.test-run"] = run + "live"
            elif case == "foreign":
                labels["org.metrics-book.test-checkout"] = str(foreign_checkout)
                assert labels[CHECKOUT] not in {str(ROOT), str(tmp_path)}
            elif case == "unlabelled":
                labels = {}
            elif case == "incomplete":
                labels.pop("org.metrics-book.test-run")
            elif case == "missing_owner":
                labels.pop(OWNER)
            elif case == "invalid_owner":
                labels[OWNER] = "9" * 100
                labels[RUN] = run + "invalid"
            elif case == "other_run":
                labels["org.metrics-book.test-run"] = run + "other"
            options = [f"--label={key}={value}" for key, value in labels.items()]
            for kind in ("volume", "network", "container"):
                # The session run ID lets the session's leak check name leftovers.
                name = f"mb_{ROOT.name}_{case}_{kind}_{session}_{run}"
                names[case, kind] = name
                if kind == "container":
                    docker_output(
                        "create",
                        f"--name={name}",
                        "--pids-limit=512",
                        "--init",
                        "--network=none",
                        *options,
                        f"--mount=type=volume,src={names[case, 'volume']},dst=/proof",
                        "--volume=/anonymous",
                        proof_image,
                        "/unused",
                    )
                else:
                    network = []
                    if kind == "network":
                        first, second, block = sha256(name.encode()).digest()[:3]
                        network = [
                            f"--subnet=10.{first}.{second}.{block // 16 * 16}/28"
                        ]
                    docker_output(kind, "create", *network, *options, name)
        anonymous = docker_output(
            "container",
            "inspect",
            '--format={{range .Mounts}}{{if eq .Destination "/anonymous"}}'
            "{{.Name}}{{end}}{{end}}",
            names["dead", "container"],
        )
        assert exists("volume", anonymous)
        cleanup_resources(tmp_path, run if teardown else None)
        assert not exists("volume", anonymous)
        for (case, kind), name in names.items():
            removed = case == "dead" or (case == "other_run" and not teardown)
            assert exists(kind, name) is not removed, (case, kind)
    finally:
        for (_case, kind), name in reversed(list(names.items())):
            if exists(kind, name):
                docker_output(
                    kind,
                    "rm",
                    *(["--force", "--volumes"] if kind == "container" else []),
                    name,
                )


def test_compose_objects_receive_ownership_and_teardown_removes_volumes(
    tmp_path: Path, proof_image: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    run = uuid4().hex
    monkeypatch.setenv("MB_TEST_DOCKER_RUN_ID", run)
    monkeypatch.setenv("MB_TEST_DOCKER_CHECKOUT", str(tmp_path))
    name = f"mb_{ROOT.name}_compose_{run}"
    subnet = f"10.{int(run[:2], 16)}.{int(run[2:4], 16)}.0/28"
    source = tmp_path / "compose.yml"
    source.write_text(
        f"services:\n  proof:\n    image: {proof_image}\n    container_name: {name}\n"
        "    command: /unused\n    init: true\n    pids_limit: 512\n"
        "    volumes: [proof:/proof]\n"
        f"volumes:\n  proof:\n    name: {name}\n"
        f"networks:\n  default:\n    name: {name}\n"
        f"    ipam:\n      config: [{{subnet: {subnet}}}]\n"
    )
    prefix = ("--file", str(source))
    try:
        docker_output(
            "compose",
            "-p",
            name,
            *prefix,
            *compose_ownership(tmp_path, prefix),
            "create",
        )
        for kind in ("container", "network", "volume"):
            assert exists(kind, name)
        cleanup_resources(tmp_path, run)
        assert not (
            tmp_path / ".metrics_book/state" / f"test-ownership-{run}-{os.getpid()}.yml"
        ).exists()
        for kind in ("container", "network", "volume"):
            assert not exists(kind, name)
    finally:
        docker_output("compose", "-p", name, *prefix, "down", "--volumes")


@pytest.mark.parametrize("in_use", [False, True])
def test_standalone_image_replaces_only_its_checkout_and_kind(
    subprocess: ModuleType,
    tmp_path: Path,
    in_use: bool,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for kind in ("JOBS", "API"):
        monkeypatch.delenv(f"MB_TEST_{kind}_IMAGE", raising=False)
    root = tmp_path / "checkout"
    for folder in ("stack/runner", "apps/api"):
        directory = root / folder
        directory.mkdir(parents=True)
        (directory / "Dockerfile").write_text("FROM scratch\nCOPY payload /payload\n")
        (directory / "Dockerfile.dockerignore").write_text("*\n!payload\n")
    (root / "payload").write_text("old")
    old = image_tag(root, "jobs")
    other_kind = image_tag(root, "api")
    foreign = _prefix(root, "jobs") + "foreign"
    current = old
    container = f"mb_{ROOT.name}_old_image_{uuid4().hex}"
    try:
        ensure_image(root, "jobs")
        ensure_image(root, "api")
        if in_use:
            docker_output(
                "create",
                f"--name={container}",
                "--pids-limit=512",
                "--init",
                "--network=none",
                old,
                "/unused",
            )
        subprocess.run(
            ["docker", "build", "-q", "-t", foreign, "-"],
            input="FROM scratch\nLABEL org.metrics-book.test-checkout=foreign\n",
            capture_output=True,
            text=True,
            check=True,
        )
        (root / "payload").write_text("new")
        current = ensure_image(root, "jobs")
        remove_image_tags(foreign, checkout=root)
        assert exists("image", current)
        assert exists("image", old) is in_use
        assert exists("image", other_kind)
        assert exists("image", foreign)
        remove_image_tags(current, checkout=root)
        assert not exists("image", current)
    finally:
        if exists("container", container):
            docker_output("container", "rm", "--force", "--volumes", container)
        for tag in {old, current, other_kind, foreign}:
            if exists("image", tag):
                docker_output("image", "rm", tag)


def test_check_deadline_removes_descendant_containers(
    subprocess: ModuleType,
    tmp_path: Path,
    repo_root: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book.checks.registry import Invocation
    from metrics_book.checks.runner import run_checks, subprocess_runner

    name = f"mb-{repo_root.name}-deadline-{uuid4().hex}"
    late = name + "-late"
    unrelated = name + "-other-check"
    image = ensure_image(repo_root, "jobs")
    program = (
        "import os,subprocess,time\n"
        "from metrics_book.dev.test_resources import owned_arguments\n"
        f"args=('run','--detach','--name',{name!r},'--init','--pids-limit=512',"
        "'--network=none','--entrypoint=/bin/sh',"
        f"{image!r},'-c','sleep 300')\n"
        "subprocess.run(['docker',*owned_arguments(args)],check=True)\n"
        f"open({str(tmp_path / 'started')!r},'w').write("
        "os.environ['MB_CHECK_DOCKER_RUN_ID'])\n"
        "time.sleep(300)\n"
    )
    invocation = Invocation(
        "container child",
        "test",
        (sys.executable, "-c", program),
        deadline_seconds=30,
    )
    created: list[str] = []

    def creation_during_grace(seconds: float) -> None:
        assert seconds == 30
        labels = json.loads(
            docker_output(
                "container", "inspect", "--format={{json .Config.Labels}}", name
            )
        )
        created.append(
            docker_output(
                "create",
                f"--name={late}",
                "--network=none",
                "--init",
                "--pids-limit=512",
                *(f"--label={key}={value}" for key, value in labels.items()),
                image,
                "/unused",
            )
        )

    monkeypatch.setattr(
        "metrics_book.checks.runner.time",
        SimpleNamespace(
            perf_counter=time.perf_counter,
            monotonic=time.monotonic,
            sleep=creation_during_grace,
        ),
    )
    try:
        docker_output(
            "run",
            "--detach",
            "--name",
            unrelated,
            "--init",
            "--pids-limit=512",
            f"--label={CHECKOUT}={repo_root}",
            f"--label={RUN}=other-check",
            f"--label={OWNER}={os.getpid()}",
            f"--label={CHECK_RUN}={uuid4().hex}",
            "--network=none",
            "--entrypoint=/bin/sh",
            image,
            "-c",
            "sleep 300",
        )
        (result,) = run_checks([invocation], subprocess_runner, tmp_path)
        assert (tmp_path / "started").exists(), result.output_tail
        assert not result.passed and result.findings[0]["code"] == "check.deadline"
        assert created and not any(exists("container", item) for item in (name, late))
        check_run = (tmp_path / "started").read_text()
        assert not (repo_root / ".metrics_book/state/check-docker" / check_run).exists()
        assert not docker_output("ps", "-aq", f"--filter=label={CHECK_RUN}={check_run}")
        for kind in ("network", "volume"):
            assert not docker_output(
                kind, "ls", "-q", f"--filter=label={CHECK_RUN}={check_run}"
            )
        assert exists("container", unrelated)
    finally:
        for container in (name, late, unrelated):
            if exists("container", container):
                docker_output("rm", "--force", container)
