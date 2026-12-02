import subprocess
import sys
from collections.abc import Callable
from pathlib import Path
from types import ModuleType
from typing import Any
from uuid import uuid4

import pytest
from cli_support import resource_prefix
from docker_test_support import docker_output, record_resource

from metrics_book.checks.test_images import ensure_image, image_tag


@pytest.fixture(autouse=True)
def unpin_images(monkeypatch: pytest.MonkeyPatch) -> None:
    for kind in ("JOBS", "API", "EVAL"):
        monkeypatch.delenv(f"MB_TEST_{kind}_IMAGE", raising=False)


def source(root: Path) -> Path:
    directory = root / "stack/runner"
    directory.mkdir(parents=True)
    (directory / "Dockerfile").write_text("FROM scratch\nCOPY payload /payload\n")
    (directory / "Dockerfile.dockerignore").write_text("*\n!payload\n")
    (root / "payload").write_text(root.name)
    return root


def test_tag_tracks_inputs_and_ignores_unrelated_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = source(tmp_path)
    original = image_tag(root, "jobs")
    (root / "unrelated").write_text("unrelated")
    assert image_tag(root, "jobs") == original
    (root / "payload").write_text("changed")
    changed = image_tag(root, "jobs")
    assert changed != original
    (root / "stack/runner/Dockerfile").write_text("FROM scratch\nCOPY payload /new\n")
    assert image_tag(root, "jobs") != changed
    from metrics_book.checks import test_images

    tag = image_tag(root, "jobs")
    api = Path(__file__).resolve().parents[4]
    api_tag = image_tag(api, "api")
    monkeypatch.setattr(test_images, "SNAPSHOT_FORMAT", "next")
    assert image_tag(root, "jobs") != tag
    assert image_tag(api, "api") != api_tag


def test_jobs_variant_uses_the_runner_manifest(tmp_path: Path) -> None:
    from metrics_book.checks.test_images import (
        _build_argv,
        _input_digest,
        context_files,
    )

    root = source(tmp_path)
    manifest = root / "stack/runner/pyproject.toml"
    manifest.write_text("[project.optional-dependencies]\nfuture-warehouse = []\n")
    kind = "jobs-future-warehouse"
    digest = _input_digest(root, kind)
    tag = image_tag(root, kind)

    assert context_files(root, kind) == context_files(root, "jobs")
    assert digest != _input_digest(root, "jobs")
    assert f"-{kind}:" in tag
    arguments = _build_argv(root, kind, digest)
    extra_index = arguments.index("WAREHOUSE_EXTRA=future-warehouse")
    assert arguments[extra_index - 1] == "--build-arg"
    assert "org.metrics-book.test-input=" + digest in arguments

    manifest.write_text("[project]\nname = 'runner'\n")
    with pytest.raises(KeyError, match=kind):
        image_tag(root, kind)


RUN_OUTPUTS = [
    "scripts/__pycache__/run.cpython-313.pyc",
    "scripts/.DS_Store",
    ".claude/skills/sql/SKILL.md",
    ".agents/skills/sql/SKILL.md",
]


@pytest.mark.parametrize("kind", ["jobs", "api", "eval"])
def test_files_written_during_a_run_leave_the_tag(tmp_path: Path, kind: str) -> None:
    # The web stack runs check_ui_project.py from the api context after the image
    # is built, and `mb skills sync` writes skills into checkouts.
    from metrics_book.checks.test_images import DOCKERFILES, context_files

    repository = Path(__file__).resolve().parents[4]
    ignore = Path(DOCKERFILES[kind] + ".dockerignore")
    for control in (Path(DOCKERFILES[kind]), ignore):
        (tmp_path / control).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / control).write_bytes((repository / control).read_bytes())
    roots = [
        line[1:].strip("/")
        for line in (repository / ignore).read_text().splitlines()
        if line.startswith("!") and (repository / line[1:].strip("/")).is_dir()
    ]
    assert roots
    for directory in roots:
        (tmp_path / directory / "scripts").mkdir(parents=True)
        (tmp_path / directory / "scripts/run.py").write_text("")
    context = context_files(tmp_path, kind)
    assert all(Path(directory, "scripts/run.py") in context for directory in roots)
    tag = image_tag(tmp_path, kind)
    for directory in roots:
        for output in RUN_OUTPUTS:
            path = tmp_path / directory / output
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"written during a run")
    assert image_tag(tmp_path, kind) == tag


def test_tag_tracks_nested_context_modes_directories_and_symlinks(
    tmp_path: Path,
) -> None:
    root = source(tmp_path)
    (root / "payload").unlink()
    payload = root / "payload"
    payload.mkdir()
    (payload / "script").write_text("content")
    (payload / "link").symlink_to("script")
    tag = image_tag(root, "jobs")
    (payload / "script").chmod(0o755)
    assert image_tag(root, "jobs") != tag
    tag = image_tag(root, "jobs")
    (payload / "empty").mkdir()
    assert image_tag(root, "jobs") != tag
    tag = image_tag(root, "jobs")
    (payload / "directory_link").symlink_to("empty", target_is_directory=True)
    assert image_tag(root, "jobs") != tag
    tag = image_tag(root, "jobs")
    ignore = root / "stack/runner/Dockerfile.dockerignore"
    ignore.write_text(ignore.read_text() + "payload/ignored\n")
    tag = image_tag(root, "jobs")
    (payload / "ignored").mkdir()
    (payload / "ignored/file").write_text("not copied")
    assert image_tag(root, "jobs") == tag


def test_concurrent_callers_build_once(
    subprocess: ModuleType, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = source(tmp_path)
    monkeypatch.delenv("MB_TEST_JOBS_IMAGE", raising=False)
    tag = image_tag(root, "jobs")
    try:
        callers = [
            subprocess.Popen(
                [sys.executable, "-m", "metrics_book.checks.test_images", "jobs"],
                cwd=root,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            for _ in range(2)
        ]
        outputs = [caller.communicate(timeout=600) for caller in callers]
        assert [caller.returncode for caller in callers] == [0, 0], outputs
        assert [out.strip() for out, _ in outputs] == [tag, tag]
        assert sum(err.count(f"Building test image {tag}") for _, err in outputs) == 1
        subprocess.run(
            ["docker", "image", "inspect", tag], capture_output=True, check=True
        )
    finally:
        subprocess.run(["docker", "image", "rm", tag], check=True, capture_output=True)


def test_stage_builds_all_images_and_cleans_only_this_checkouts_old_tags(
    subprocess: ModuleType,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """One run proves both sides: the old jobs image is in use and stays, the old
    api image is free and goes, with their failure markers and project tags."""
    from metrics_book.checks.test_images import (
        _cleanup,
        _locked,
        _prefix,
        prepare_images,
    )

    root = source(tmp_path / "checkout")
    for kind, directory in (("api", "apps/api"), ("eval", "stack/agent_evals")):
        monkeypatch.delenv(f"MB_TEST_{kind.upper()}_IMAGE", raising=False)
        folder = root / directory
        folder.mkdir(parents=True)
        (folder / "Dockerfile").write_text("FROM scratch\nCOPY payload /payload\n")
        (folder / "Dockerfile.dockerignore").write_text("*\n!payload\n")
    monkeypatch.delenv("MB_TEST_JOBS_IMAGE", raising=False)
    other = source(tmp_path / "other")
    old = ensure_image(root, "jobs")
    free = ensure_image(root, "api")
    preserved = ensure_image(other, "jobs")
    orphan = source(tmp_path / "orphan")
    abandoned = ensure_image(orphan, "jobs")
    orphan.rename(tmp_path / "moved")
    # The free api image's project tag is the oldest, so only use could keep it.
    project_free = _prefix(root, "project") + "free"
    docker_output("tag", free, project_free)
    tags = [old, free, preserved, abandoned, project_free]
    container = resource_prefix() + "-in-use-" + old.split(":")[1]
    record_resource("container", container)
    subprocess.run(
        [
            "docker",
            "create",
            "--name",
            container,
            "--network",
            "none",
            "--read-only",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges:true",
            "--user",
            "65534:65534",
            old,
            "/unused",
        ],
        check=True,
        capture_output=True,
    )

    def present(tag: str) -> bool:
        return (
            subprocess.run(
                ["docker", "image", "inspect", tag], capture_output=True, check=False
            ).returncode
            == 0
        )

    try:
        (root / "payload").write_text("new source")
        state = root / ".metrics_book/state/test-images"
        failed = state / (old.replace(":", "_") + ".failed")
        failed.write_text("previous failure")
        failed_free = state / (free.replace(":", "_") + ".failed")
        failed_free.write_text("previous failure")
        with _locked(root, old):
            prepared = prepare_images(root)
            assert failed.exists()
            assert present(old)
        project_old = _prefix(root, "project") + "old"
        project_new = _prefix(root, "project") + "new"
        tags.extend((project_old, project_new))
        for original, project_tag in (
            (old, project_old),
            (prepared["MB_TEST_JOBS_IMAGE"], project_new),
        ):
            docker_output("tag", original, project_tag)
        with _locked(root, "project-use"):
            _cleanup(root, set(prepared.values()))
            docker_output("image", "inspect", project_free)
            docker_output("image", "inspect", project_old)
        _cleanup(root, set(prepared.values()))
        docker_output("image", "inspect", project_new)
        assert present(project_old)
        assert not present(project_free)
        assert failed.exists()
        assert failed.with_suffix(".lock").exists()
        assert not failed_free.exists()
        assert not failed_free.with_suffix(".lock").exists()
        tags.extend(prepared.values())
        assert set(prepared) == {
            "MB_TEST_JOBS_IMAGE",
            "MB_TEST_API_IMAGE",
            "MB_TEST_EVAL_IMAGE",
        }
        for tag in (*prepared.values(), preserved):
            subprocess.run(
                ["docker", "image", "inspect", tag],
                check=True,
                capture_output=True,
            )
        assert present(old)
        assert not present(free)
        assert present(abandoned)
    finally:
        subprocess.run(["docker", "rm", container], check=True, capture_output=True)
        for tag in tags:
            if present(tag):
                subprocess.run(
                    ["docker", "image", "rm", tag],
                    check=True,
                    capture_output=True,
                )


def test_stage_passes_the_same_source_tags_to_suites(tmp_path: Path) -> None:
    from metrics_book.checks.registry import Invocation, test_image_stage

    root = source(tmp_path)
    for directory in ("apps/api", "stack/agent_evals"):
        folder = root / directory
        folder.mkdir(parents=True)
        (folder / "Dockerfile").write_text("FROM scratch\nCOPY payload /payload\n")
        (folder / "Dockerfile.dockerignore").write_text("*\n!payload\n")
    suite = Invocation(
        "pytest apps/cli", "python", ("pytest",), environment={"EXISTING": "retained"}
    )
    readers = {
        "pytest apps/cli",
        "pytest_agent_evals",
        "pytest stack/runner",
        "monitoring_tests",
        "stack_tests",
        "vitest apps/api",
    }
    stage, suites = test_image_stage(
        root,
        [
            suite,
            *(Invocation(name, "test", ()) for name in readers - {suite.name}),
            Invocation("e2e", "test", ()),
            Invocation("vitest apps/web", "test", ()),
        ],
    )
    assert {each.name for each in suites if each.after == {"test_images"}} == readers
    assert all(not each.environment for each in suites if each.name not in readers)
    assert stage.argv[-1] == "--all"
    assert suites[0].environment == {
        "EXISTING": "retained",
        **{
            f"MB_TEST_{kind.upper()}_IMAGE": image_tag(root, kind)
            for kind in ("jobs", "api", "eval")
        },
    }


def test_source_change_during_build_preserves_the_snapshot(
    subprocess: ModuleType, tmp_path: Path
) -> None:
    root = source(tmp_path)
    tag = image_tag(root, "jobs")
    caller = subprocess.Popen(
        [sys.executable, "-m", "metrics_book.checks.test_images", "jobs"],
        cwd=root,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    assert caller.stderr is not None
    assert "Building test image" in caller.stderr.readline()
    (root / "payload").write_text("source changed while building")
    stdout, stderr = caller.communicate(timeout=600)
    container = resource_prefix() + "-snapshot-" + uuid4().hex
    record_resource("container", container)
    try:
        assert caller.returncode == 0, (stdout, stderr)
        assert stdout.strip() == tag
        subprocess.run(
            [
                "docker",
                "create",
                "--name",
                container,
                "--network",
                "none",
                "--read-only",
                "--cap-drop",
                "ALL",
                "--security-opt",
                "no-new-privileges:true",
                "--user",
                "65534:65534",
                tag,
                "/unused",
            ],
            check=True,
            capture_output=True,
        )
        import io
        import tarfile

        copied = subprocess.run(
            ["docker", "cp", container + ":/payload", "-"],
            check=True,
            capture_output=True,
        )
        with tarfile.open(fileobj=io.BytesIO(copied.stdout)) as archive:
            payload = archive.extractfile("payload")
            assert payload is not None
            original = payload.read()
            assert original == root.name.encode()
        # That the changed source builds a new image with the new payload is
        # ordinary tag tracking: test_tag_tracks_inputs_and_ignores_unrelated_files
        # and the stage test, which rebuilds after a payload change.
    finally:
        subprocess.run(["docker", "rm", container], capture_output=True, check=False)
        subprocess.run(["docker", "image", "rm", tag], capture_output=True, check=False)


@pytest.mark.parametrize("pin", ["foreign", "missing"])
def test_pinned_tags_are_verified_without_building(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, pin: str
) -> None:
    verify_pinned_tag(tmp_path, monkeypatch, pin, subprocess)


def test_mislabeled_pinned_tag_is_verified_without_building(
    subprocess: ModuleType, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    verify_pinned_tag(tmp_path, monkeypatch, "mislabeled", subprocess)


def verify_pinned_tag(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, pin: str, subprocess: ModuleType
) -> None:
    root = source(tmp_path)
    tag = "python:3.13" if pin == "foreign" else image_tag(root, "jobs")
    if pin == "mislabeled":
        subprocess.run(
            ["docker", "build", "-q", "-f", "stack/runner/Dockerfile", "-t", tag, "."],
            cwd=root,
            check=True,
            capture_output=True,
        )
    monkeypatch.setenv("MB_TEST_JOBS_IMAGE", tag)
    try:
        caller = subprocess.run(
            [sys.executable, "-m", "metrics_book.checks.test_images", "jobs"],
            cwd=root,
            capture_output=True,
            text=True,
            timeout=600,
            check=False,
        )
        assert caller.returncode == 1, caller.stdout + caller.stderr
        assert "Pinned" in caller.stderr
        import json

        from metrics_book.checks.test_images import _input_digest

        finding = json.loads(caller.stderr)
        assert finding["field"] == "MB_TEST_JOBS_IMAGE"
        assert _input_digest(root, "jobs") in finding["rule"]
        assert "actual digest" in finding["rule"]
        assert finding["value"] in (None, "", "<no value>")
        assert "Building test image" not in caller.stderr
        if pin == "missing":
            assert (
                subprocess.run(
                    ["docker", "image", "inspect", tag],
                    capture_output=True,
                    check=False,
                ).returncode
                != 0
            )
    finally:
        if pin != "foreign":
            subprocess.run(
                ["docker", "image", "rm", tag], capture_output=True, check=False
            )


def test_context_path_refusal_is_a_finding(tmp_path: Path) -> None:
    import json

    root = source(tmp_path)
    (root / "payload").unlink()
    (root / "payload/.env").mkdir(parents=True)
    caller = subprocess.run(
        [sys.executable, "-m", "metrics_book.checks.test_images", "jobs"],
        cwd=root,
        check=False,
        capture_output=True,
        text=True,
    )
    assert caller.returncode == 1
    assert "Traceback" not in caller.stderr
    finding = json.loads(caller.stderr)
    assert finding["code"] == "check.test_image"
    assert finding["field"] == "payload/.env"
    assert finding["suggestion"]


def test_newer_failure_marker_refuses_a_retry(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    check_failure_marker_retry(tmp_path, capsys, True, subprocess)


def test_older_failure_marker_allows_a_retry(
    subprocess: ModuleType, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    check_failure_marker_retry(tmp_path, capsys, False, subprocess)


def check_failure_marker_retry(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    newer: bool,
    subprocess: ModuleType,
) -> None:
    import os
    import time

    from metrics_book.output.refusal import RefusalError

    root = source(tmp_path)
    tag = image_tag(root, "jobs")
    failed = (
        root / ".metrics_book/state/test-images" / (tag.replace(":", "_") + ".failed")
    )
    failed.parent.mkdir(parents=True)
    failed.write_text("recorded failure")
    timestamp = time.time() + (3600 if newer else -3600)
    os.utime(failed, (timestamp, timestamp))
    try:
        if newer:
            with pytest.raises(RefusalError, match="recorded failure"):
                ensure_image(root, "jobs")
        else:
            assert ensure_image(root, "jobs") == tag
            assert not failed.exists()
            (root / "stack/runner/Dockerfile").write_text(
                "FROM scratch\nINVALID instruction\n"
            )
            with pytest.raises(RefusalError) as caught:
                ensure_image(root, "jobs")
            suggestion = caught.value.refusals[0].suggestion
            assert suggestion is not None
            assert "Docker daemon" in suggestion
        assert ("Building test image" in capsys.readouterr().err) is not newer
    finally:
        subprocess.run(["docker", "image", "rm", tag], capture_output=True, check=False)


@pytest.mark.parametrize(
    "arguments", [[], ["wrong"], ["jobs-unknown"], ["jobs", "extra"]]
)
def test_module_usage_errors_exit_two(arguments: list[str], tmp_path: Path) -> None:
    root = source(tmp_path)
    (root / "stack/runner/pyproject.toml").write_text(
        "[project.optional-dependencies]\nknown = []\n"
    )
    caller = subprocess.run(
        [sys.executable, "-m", "metrics_book.checks.test_images", *arguments],
        cwd=root,
        check=False,
        capture_output=True,
        text=True,
    )
    try:
        assert caller.returncode == 2
        assert "usage:" in caller.stderr
        assert "Traceback" not in caller.stderr
    finally:
        if caller.returncode == 0:
            subprocess.run(
                ["docker", "image", "rm", image_tag(root, "jobs")],
                check=False,
                capture_output=True,
            )


@pytest.mark.parametrize("kind", ["jobs", "api", "eval"])
def test_hashed_files_equal_the_real_docker_context(
    subprocess: ModuleType, tmp_path: Path, kind: str
) -> None:
    import tarfile

    from metrics_book.checks.test_images import DOCKERFILES, _prefix, context_files

    root = Path(__file__).resolve().parents[4]
    controls = {Path(DOCKERFILES[kind]), Path(DOCKERFILES[kind] + ".dockerignore")}
    expected = context_files(root, kind)
    expected |= {
        parent for path in expected for parent in path.parents if parent != Path(".")
    }
    audit = tmp_path / "Dockerfile"
    audit.write_text("FROM scratch\nCOPY . /context\n")
    Path(str(audit) + ".dockerignore").write_text(
        (root / DOCKERFILES[kind]).with_suffix(".dockerignore").read_text()
    )
    nonce = uuid4().hex
    tag = _prefix(root, "context-" + kind) + nonce
    container = resource_prefix() + "-context-" + kind + "-" + nonce
    archive = root / ".metrics_book/state" / ("context-" + kind + ".tar")
    record_resource("image", tag)
    record_resource("container", container)
    try:
        subprocess.run(
            ["docker", "build", "-q", "-f", str(audit), "-t", tag, "."],
            cwd=root,
            check=True,
            capture_output=True,
        )
        subprocess.run(
            [
                "docker",
                "create",
                "--name",
                container,
                "--network",
                "none",
                "--read-only",
                "--cap-drop",
                "ALL",
                "--security-opt",
                "no-new-privileges:true",
                "--user",
                "65534:65534",
                tag,
                "/unused",
            ],
            check=True,
            capture_output=True,
        )
        subprocess.run(
            ["docker", "export", "-o", str(archive), container],
            check=True,
            capture_output=True,
        )
        with tarfile.open(archive) as exported:
            copied = {
                Path(member.name).relative_to("context")
                for member in exported
                if member.name.startswith("context/")
                and member.name.rstrip("/") != "context"
            }
        assert copied | controls == expected
    finally:
        subprocess.run(["docker", "rm", container], check=False, capture_output=True)
        subprocess.run(["docker", "image", "rm", tag], check=False, capture_output=True)
        archive.unlink(missing_ok=True)


def test_stage_builds_images_concurrently(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Each build waits until all three have started, so the stage passes the
    barrier only when it runs them at once, and it reports every refusal, not
    the first. The successful stage with real builds is proven by
    test_stage_builds_all_images_and_cleans_only_this_checkouts_old_tags."""
    from threading import Barrier

    from metrics_book.checks import test_images
    from metrics_book.checks.test_images import DOCKERFILES, prepare_images
    from metrics_book.output.refusal import RefusalError

    root = source(tmp_path)
    (root / "stack/runner/pyproject.toml").write_text(
        "[project.optional-dependencies]\nknown = []\n"
    )
    for path in DOCKERFILES.values():
        dockerfile = root / path
        dockerfile.parent.mkdir(parents=True, exist_ok=True)
        dockerfile.write_text("FROM scratch\nCOPY payload /payload\n")
        Path(str(dockerfile) + ".dockerignore").write_text("*\n!payload\n")
    together = Barrier(len(DOCKERFILES), timeout=30)
    started: set[str] = set()

    def build(root: Path, kind: str, tag: str) -> str:
        started.add(kind)
        together.wait()
        raise test_images._failure("synthetic build refusal", tag)

    monkeypatch.setattr(test_images, "_ensure_image", build)
    with pytest.raises(RefusalError) as caught:
        prepare_images(root)
    assert started == set(DOCKERFILES)
    assert {each.field for each in caught.value.refusals} == {
        image_tag(root, kind) for kind in DOCKERFILES
    }
    assert len(caught.value.refusals) == len(DOCKERFILES)


def test_build_and_lock_timeouts_refuse(
    subprocess: ModuleType, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.checks import test_images
    from metrics_book.output.refusal import RefusalError

    root = source(tmp_path)
    with test_images._locked(root, "held"):
        monkeypatch.setattr(test_images, "LOCK_WAIT_SECONDS", 0)
        with (
            pytest.raises(RefusalError, match="Timed out waiting"),
            test_images._locked(root, "held"),
        ):
            pytest.fail("A held lock was acquired")
    monkeypatch.setattr(test_images, "BUILD_TIMEOUT_SECONDS", 0)
    try:
        with pytest.raises(RefusalError, match="build exceeded"):
            ensure_image(root, "jobs")
        monkeypatch.setattr(test_images, "BUILD_TIMEOUT_SECONDS", 1800)
        assert ensure_image(root, "jobs") == image_tag(root, "jobs")
    finally:
        subprocess.run(
            ["docker", "image", "rm", image_tag(root, "jobs")],
            check=False,
            capture_output=True,
        )


def test_unsupported_architecture() -> None:
    from metrics_book.checks.test_images import _architecture
    from metrics_book.output.refusal import RefusalError

    with pytest.raises(RefusalError) as caught:
        _architecture("unsupported")
    assert caught.value.refusals[0].value == "unsupported"


@pytest.mark.parametrize("value", [None, "digest", 3.0])
def test_image_refusal_keeps_the_measured_value(
    value: str | float | None, capsys: pytest.CaptureFixture[str]
) -> None:
    import json
    from dataclasses import asdict

    import typer

    from metrics_book.checks.report import report
    from metrics_book.checks.runner import CheckResult
    from metrics_book.checks.test_images import _failure

    finding = asdict(_failure("image refused", "MB_TEST_JOBS_IMAGE", value).refusals[0])
    result = CheckResult(
        "images", "test", False, 0, "", exit_code=None, findings=(finding,)
    )
    with pytest.raises(typer.Exit):
        report(
            "check",
            [result],
            json_output=True,
            results_key="checks",
            code="check.failed",
            nothing_to_do="",
        )
    assert json.loads(capsys.readouterr().out)["refusals"][0]["value"] == value


@pytest.mark.parametrize("missing", ["docker", "Dockerfile"])
def test_image_oserror_is_a_finding(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, missing: str
) -> None:
    import json

    root = source(tmp_path)
    field = "docker"
    if missing == "docker":
        monkeypatch.setenv("PATH", str(tmp_path / "empty"))
    else:
        field = str(root / "stack/runner/Dockerfile")
        Path(field).unlink()
    result = subprocess.run(
        [sys.executable, "-m", "metrics_book.checks.test_images", "jobs"],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 1
    finding = json.loads(result.stderr)
    assert finding["code"] == "check.test_image"
    assert finding["field"] == field
    assert "Traceback" not in result.stderr


def test_eval_network_error_keeps_docker_text(
    evaluate: Callable[..., tuple[dict[str, Any], Path]],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    import json
    import os
    import shlex
    import shutil

    docker = shutil.which("docker")
    assert docker is not None
    missing = resource_prefix() + "-absent-" + uuid4().hex
    binary = tmp_path / "bin/docker"
    binary.parent.mkdir()
    binary.write_text(
        f'#!/bin/sh\nexec {shlex.quote(docker)} --context {missing} "$@"\n'
    )
    binary.chmod(0o755)
    monkeypatch.setenv("PATH", str(binary.parent) + os.pathsep + os.environ["PATH"])
    monkeypatch.setenv("MB_EVAL_OPENAI_API_KEY", "unused-test-credential")
    monkeypatch.setenv("MB_EVAL_TOKEN_CAP", "1000")
    task = tmp_path / "stack/agent_evals/tasks/probe"
    task.mkdir(parents=True)
    for name in ("task.md", "setup", "grade.py"):
        (task / name).write_text("")
    (tmp_path / "skills.lock.yml").write_text("skills: []\n")
    from metrics_book.output.refusal import RefusalError

    with pytest.raises(RefusalError) as refusal:
        evaluate(tmp_path, "probe", 1, "codex", "off", image="unused")
    report = json.loads((tmp_path / refusal.value.changed[0]).read_text())
    assert report["runs"][0]["reasons"] == ["infrastructure_unavailable"]
    assert report["runs"][0]["passed"] is None
    error = capsys.readouterr().err
    assert missing in error and "not found" in error
    assert "unused-test-credential" not in error


def test_eval_network_error_strips_url_userinfo() -> None:
    from metrics_book.agent_evals.docker import EvalNetworkError

    assert (
        str(EvalNetworkError("Docker: https://user:password@example.invalid/path"))
        == "Docker: https://example.invalid/path"
    )
