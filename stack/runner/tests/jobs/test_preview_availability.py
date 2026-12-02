import shutil
from dataclasses import replace
from pathlib import Path
from subprocess import Popen

import pytest
from runner_support import Receiver
from testkit.reports import install_reports

from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs.report_previews import run

ROOT = Path(__file__).resolve().parents[4]


@pytest.mark.parametrize("enabled", [True, False])
def test_preview_availability_has_an_accurate_diagnostic_and_heartbeat(
    context: JobContext,
    receiver: Receiver,
    monkeypatch: pytest.MonkeyPatch,
    enabled: bool,
) -> None:
    shutil.copytree(
        ROOT / "examples/ecommerce/semantic",
        context.project.root / "semantic",
        dirs_exist_ok=True,
    )
    install_reports(context.project.root)
    context.project = replace(
        context.project, stack=replace(context.project.stack, report_previews=enabled)
    )
    monkeypatch.delenv("REPORT_PREVIEW_PRIVATE_JWK", raising=False)
    monkeypatch.setenv("REPORT_PREVIEW_API_URL", "http://localhost:3000")
    monkeypatch.setenv("PUBLIC_BASE_URL", "http://localhost:3000")
    monkeypatch.setenv(
        "REPORT_PREVIEW_ASSETS_URI",
        (ROOT / ".metrics_book/state/preview-assets").as_uri(),
    )
    monkeypatch.setenv("GATUS_URL", receiver.url)
    monkeypatch.setenv("GATUS_TOKEN", "synthetic-test-heartbeat")
    monkeypatch.delenv("VICTORIAMETRICS_URL", raising=False)
    run(context)
    steps = context.connection.execute(
        "select status,detail->>'code' from run_step where run_id=%s", (context.run_id,)
    ).fetchall()
    if enabled:
        assert steps == [("failed", "preview_key_missing")]
        assert len(receiver.received) == 1
        assert "success=false" in receiver.received[0][0]
    else:
        assert steps == []
        assert receiver.received == []


def test_preview_rejects_a_real_commit_mismatch(
    preview_stack: dict[str, object],
) -> None:
    from metrics_book_runner.jobs.report_previews import confirm_api_sha

    with pytest.raises(ValueError, match=r"^preview_api_sha_mismatch$"):
        confirm_api_sha(str(preview_stack["origin"]), "wrong-commit")


def test_preview_waits_for_api_recovery(preview_stack: dict[str, object]) -> None:
    import time
    from threading import Timer

    import httpx
    from testkit.postgres import docker

    from metrics_book_runner.jobs.report_previews import confirm_api_sha

    api = str(preview_stack["origin"])
    sha = httpx.get(api + "/health", timeout=600).json()["git_sha"]
    name = str(preview_stack["database_name"]) + "_anfra"
    docker("pause", name)
    try:
        deadline = time.monotonic() + 600
        while httpx.get(api + "/health", timeout=600).status_code == 200:
            assert time.monotonic() < deadline
            time.sleep(0.2)
        with pytest.raises(ValueError, match=r"^preview_api_sha_mismatch$"):
            confirm_api_sha(api, "wrong-commit", wait_seconds=0)
        with pytest.raises(ValueError, match=r"^preview_api_unavailable$"):
            confirm_api_sha(api, sha, wait_seconds=0)
        recovery = Timer(2, docker, args=("unpause", name))
        recovery.start()
        try:
            confirm_api_sha(api, sha)
        finally:
            recovery.join()
    finally:
        if docker("inspect", "--format", "{{.State.Paused}}", name).strip() == "true":
            docker("unpause", name)


def test_preview_retries_a_real_api_transport_failure(
    preview_stack: dict[str, object],
) -> None:
    import os
    import signal
    from threading import Timer

    from metrics_book_runner.jobs.report_previews import confirm_api_sha

    child = preview_stack["child"]
    assert isinstance(child, Popen)
    os.killpg(child.pid, signal.SIGSTOP)
    try:
        with pytest.raises(ValueError, match=r"^preview_api_unavailable$"):
            confirm_api_sha(
                str(preview_stack["origin"]),
                str(preview_stack["git_sha"]),
                wait_seconds=0,
            )
        recovery = Timer(20, os.killpg, args=(child.pid, signal.SIGCONT))
        recovery.start()
        try:
            confirm_api_sha(str(preview_stack["origin"]), str(preview_stack["git_sha"]))
        finally:
            recovery.join()
    finally:
        os.killpg(child.pid, signal.SIGCONT)
