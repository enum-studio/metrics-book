import json
import subprocess
import sys
from collections.abc import Sequence
from pathlib import Path

import pytest
from cli_support import old_shape
from dev_support import COMMIT, FakeExecutor
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.dev import DevError
from metrics_book.dev.identity import derive_dev_identity
from metrics_book.dev.process import (
    CaptureTimeoutError,
    CaptureTooLargeError,
    SubprocessExecutor,
)
from metrics_book.dev.stack import SIZING_ENV_FILE, existing_stack
from metrics_book.dev.workspace import locate
from metrics_book.sizing import Host, size


@pytest.fixture
def in_acme(acme: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    (acme / "access/assignments.yml").unlink()
    monkeypatch.delenv("DOCKER_HOST", raising=False)
    monkeypatch.delenv("DOCKER_CONTEXT", raising=False)
    monkeypatch.chdir(acme)
    return acme


def test_build_prints_the_four_image_variables_compose_reads(
    in_acme: Path, executor: FakeExecutor
) -> None:
    result = CliRunner().invoke(app, ["build"])

    assert result.exit_code == 0, result.stderr
    assert result.stdout.splitlines() == [
        f"MB_API_IMAGE=acme-api:{COMMIT}",
        f"MB_JOBS_IMAGE=acme-jobs:{COMMIT}",
        f"MB_ANFRA_IMAGE=acme-anfra:{COMMIT}",
        f"MB_CERBOS_IMAGE=acme-cerbos:{COMMIT}",
    ]
    assert len(executor.runs()) == 4


def test_build_json_is_one_document_and_nothing_else(
    in_acme: Path, executor: FakeExecutor
) -> None:
    result = CliRunner().invoke(app, ["build", "--json"])

    assert result.exit_code == 0, result.stderr
    assert old_shape(json.loads(result.stdout)) == {
        "images": {
            "MB_API_IMAGE": f"acme-api:{COMMIT}",
            "MB_JOBS_IMAGE": f"acme-jobs:{COMMIT}",
            "MB_ANFRA_IMAGE": f"acme-anfra:{COMMIT}",
            "MB_CERBOS_IMAGE": f"acme-cerbos:{COMMIT}",
        }
    }


@pytest.mark.parametrize("command", [("build",), ("dev", "up")])
def test_a_warehouse_that_cannot_build_is_refused_before_anything_is_built_or_stopped(
    in_acme: Path, executor: FakeExecutor, command: tuple[str, ...]
) -> None:
    stack = in_acme / "stack.yml"
    text = stack.read_text()
    duckdb = "  type: duckdb\n  settings: {}\n"
    assert text.count(duckdb) == 1
    stack.write_text(
        text.replace(
            duckdb,
            "  type: snowflake\n  settings:\n    account: sample\n"
            "    database: sample\n    warehouse: sample\n"
            "    owner_user: owner\n    owner_role: owner\n"
            "    statement_timeout_seconds: 1\n    max_chain_runs_per_day: 24\n",
        )
    )

    result = CliRunner().invoke(app, [*command, "--json"])

    assert result.exit_code == 1, result.output
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert (refusal["code"], refusal["field"], refusal["value"]) == (
        "warehouse.build_not_ready",
        "warehouse.type",
        "snowflake",
    )
    assert executor.calls == []


@pytest.mark.usefixtures("executor")
def test_build_json_refuses_a_report_missing_from_its_metadata(in_acme: Path) -> None:
    for command in (
        ["git", "init", "--quiet"],
        [
            "git",
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "--quiet",
            "--allow-empty",
            "-m",
            "Initialize test project",
        ],
    ):
        subprocess.run(command, cwd=in_acme, check=True, capture_output=True)
    apps = in_acme / "semantic/apps"
    apps.mkdir(parents=True, exist_ok=True)
    report = apps / "unlisted.html"
    report.write_text("<!doctype html>")
    meta = apps / "_meta.yaml"
    meta.write_text("apps: {}\n")

    result = CliRunner().invoke(app, ["build", "--json"])

    assert result.exit_code == 1
    document = json.loads(result.stdout)
    assert document["ok"] is False
    (refusal,) = document["refusals"]
    assert refusal["code"] == "dev.refused"
    assert refusal["field"] == "semantic/apps"
    assert "_meta.yaml" in refusal["suggestion"]
    assert str(report) in refusal["rule"]
    assert str(meta) in refusal["rule"]


def test_build_with_core_builds_the_checkout_first(
    in_acme: Path, core: Path, executor: FakeExecutor
) -> None:
    result = CliRunner().invoke(app, ["build", "--core", str(core), "--json"])

    assert result.exit_code == 0, result.stderr
    tags = [run.argv[run.argv.index("--tag") + 1] for run in executor.runs()]
    local = derive_dev_identity(core).project_name
    assert tags[:2] == [f"metrics-book-api:{local}", f"metrics-book-jobs:{local}"]
    assert len(tags) == 6


@pytest.mark.parametrize(
    "arguments", [["build"], ["dev", "up"], ["dev", "down"], ["dev", "reset"]]
)
def test_outside_a_project_every_command_refuses_and_runs_nothing(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    executor: FakeExecutor,
    arguments: list[str],
) -> None:
    monkeypatch.chdir(tmp_path)

    result = CliRunner().invoke(app, arguments)

    assert result.exit_code == 2
    assert result.stdout == ""
    assert f"no stack.yml in {tmp_path.resolve()}" in result.stderr
    assert "mb init" in result.stderr
    assert executor.runs() == []


def test_up_prints_where_the_stack_is(in_acme: Path, executor: FakeExecutor) -> None:
    result = CliRunner().invoke(app, ["dev", "up"])

    identity = derive_dev_identity(in_acme)
    assert result.exit_code == 0, result.stderr
    assert result.stdout.splitlines() == [
        f"The stack {identity.project_name} is up.",
        f"Preview: http://localhost:{identity.port}",
        f"Connector: http://localhost:{identity.port}/api/mcp",
    ]


def test_up_json_is_one_document_without_a_password(
    in_acme: Path, executor: FakeExecutor
) -> None:
    result = CliRunner().invoke(app, ["dev", "up", "--json"])

    identity = derive_dev_identity(in_acme)
    assert result.exit_code == 0, result.stderr
    document = json.loads(result.stdout)
    assert document["project_name"] == identity.project_name
    assert document["port"] == identity.port
    assert document["url"] == f"http://localhost:{identity.port}"
    assert document["connector_url"] == f"http://localhost:{identity.port}/api/mcp"
    assert document["images"]["MB_API_IMAGE"] == f"acme-api:{COMMIT}"
    assert document["sample_data_request_id"] is None
    assert document["sample_data_watch"] == "mb dev logs jobs"
    passwords = (in_acme / ".metrics_book/state/dev/passwords.env").read_text()
    for line in passwords.splitlines():
        assert line.partition("=")[2] not in result.stdout + result.stderr


def test_up_requests_scheduled_sample_chain_and_reports_its_id(
    in_acme: Path, executor: FakeExecutor
) -> None:
    workspace = locate(in_acme)
    assert any(
        schedule.job == "chain" for schedule in workspace.project.stack.schedules
    )
    command = "exec --no-TTY jobs mbr request chain --unless-passed-or-running --by"
    executor.sample_data_request_id = "bb033cd5-47fb-4532-8ef5-2306b9a99a96\n"
    result = CliRunner().invoke(app, ["dev", "up", "--json"])
    assert result.exit_code == 0, result.stderr
    # After up, whose host sizing the stack's env files then include.
    expected = existing_stack(workspace, executor).compose(
        *command.split(), "mb dev up"
    )
    requests = [
        call for call in executor.calls if "--unless-passed-or-running" in call.argv
    ]
    assert [call.argv for call in requests] == [tuple(expected)]
    assert (
        json.loads(result.stdout)["sample_data_request_id"]
        == executor.sample_data_request_id.strip()
    )


def test_up_waits_for_the_sample_data_run_it_requested(
    in_acme: Path, executor: FakeExecutor, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.dev import stack

    waited: list[dict[str, object]] = []

    def run_job(_workspace, _executor, pipeline, **options):
        waited.append({"pipeline": pipeline, **options})
        return {"outcome": "passed", "rows": 4096, "duration_ms": 61000}

    monkeypatch.setattr(stack, "run_job", run_job)
    executor.sample_data_request_id = "bb033cd5-47fb-4532-8ef5-2306b9a99a96\n"
    result = CliRunner().invoke(
        app, ["dev", "up", "--wait", "--wait-timeout", "900", "--json"]
    )
    assert result.exit_code == 0, result.stderr
    assert waited == [
        {
            "pipeline": "chain",
            "wait": True,
            "dry_run": False,
            "timeout": 900,
            "request_id": "bb033cd5-47fb-4532-8ef5-2306b9a99a96",
        }
    ]
    assert json.loads(result.stdout)["sample_data"] == {
        "outcome": "passed",
        "rows": 4096,
        "duration_ms": 61000,
    }
    # Nothing requested: nothing to wait for.
    waited.clear()
    executor.sample_data_request_id = "\n"
    result = CliRunner().invoke(app, ["dev", "up", "--wait", "--json"])
    assert result.exit_code == 0, result.stderr
    assert waited == []
    assert json.loads(result.stdout)["sample_data"] is None


def test_up_with_an_old_engine_exits_1_with_the_sentence(
    in_acme: Path, executor: FakeExecutor
) -> None:
    executor.engine_version = "27.5.1"

    result = CliRunner().invoke(app, ["dev", "up"])

    assert result.exit_code == 1
    assert result.stdout == ""
    assert "needs Docker Engine 28 or newer" in result.stderr
    assert executor.runs() == []


def test_down_and_reset_differ_only_in_the_volumes(
    in_acme: Path, executor: FakeExecutor
) -> None:
    down = CliRunner().invoke(app, ["dev", "down", "--json"])
    reset = CliRunner().invoke(app, ["dev", "reset", "--json"])

    assert json.loads(down.stdout)["volumes_removed"] is False
    assert json.loads(reset.stdout)["volumes_removed"] is True
    kept, removed = (run.argv for run in executor.runs())
    assert "--volumes" not in kept
    assert removed[-1] == "--volumes"


def test_logs_prints_what_the_service_wrote(
    in_acme: Path, executor: FakeExecutor
) -> None:
    executor.log = "api: listening\napi: ready\n"

    text = CliRunner().invoke(app, ["dev", "logs", "api"])
    as_json = CliRunner().invoke(app, ["dev", "logs", "api", "--json"])

    assert text.exit_code == 0, text.stderr
    assert text.stdout == "api: listening\napi: ready\n"
    assert old_shape(json.loads(as_json.stdout)) == {
        "service": "api",
        "log": "api: listening\napi: ready\n",
    }


def test_logs_of_an_unknown_service_exits_1(
    in_acme: Path, executor: FakeExecutor
) -> None:
    result = CliRunner().invoke(app, ["dev", "logs", "nosuch"])

    assert result.exit_code == 1
    assert "nosuch is not a service of compose.yml" in result.stderr


@pytest.mark.parametrize(
    ("pipeline", "code", "field", "value"),
    [
        ("unknown", "dev.pipeline_unknown", "pipeline", "unknown"),
        ("chain", "dev.stack_stopped", "stack", "stopped"),
    ],
)
def test_run_refusals_are_structured_and_do_not_enqueue(
    in_acme: Path,
    executor: FakeExecutor,
    pipeline: str,
    code: str,
    field: str,
    value: str,
) -> None:
    executor.run_refusal = field

    result = CliRunner().invoke(app, ["dev", "run", pipeline, "--json"])

    assert result.exit_code == 1
    document = json.loads(result.stdout)
    (refusal,) = document["refusals"]
    assert refusal["code"] == code
    assert refusal["field"] == field
    assert refusal["value"] == value
    assert refusal["rule"]
    assert refusal["suggestion"]
    assert not any("request" in call.argv for call in executor.calls)


@pytest.mark.parametrize(
    ("outcome", "exit_code"), [("passed", 0), ("failed", 1), ("skipped", 1)]
)
def test_run_wait_reports_measurements_and_exits_by_outcome(
    in_acme: Path, executor: FakeExecutor, outcome: str, exit_code: int
) -> None:
    failed_step = "load" if outcome == "failed" else ""
    executor.run_row = json.dumps(
        {
            "run_id": f"{COMMIT[:8]}-1234-4234-8234-123456789abc",
            "outcome": outcome,
            "rows": "23",
            "duration_ms": "1500",
            "failed_step": failed_step,
        }
    )

    result = CliRunner().invoke(app, ["dev", "run", "chain", "--wait", "--json"])

    assert result.exit_code == exit_code, result.exception
    document = json.loads(result.stdout)
    assert document["run_id"] == f"{COMMIT[:8]}-1234-4234-8234-123456789abc"
    assert document["outcome"] == outcome
    assert document["rows"] == 23
    assert document["duration_ms"] == 1500
    assert document["failed_step"] == (failed_step or None)
    (poll,) = [call for call in executor.calls if "node" in call.argv]
    request_id = "12345678-1234-4234-8234-123456789abc"
    assert poll.argv[-7:] == (
        "exec",
        "-T",
        "api",
        "node",
        "--input-type=module",
        "-",
        request_id,
    )
    assert poll.stdin is not None
    assert "process.env.DATABASE_URL" in poll.stdin
    assert "request.id=$1::uuid" in poll.stdin
    assert "values: [process.argv[2]]" in poll.stdin
    assert request_id not in poll.stdin
    assert poll.timeout is not None and 0 < poll.timeout <= 600
    assert "psql" not in poll.argv and "PGOPTIONS" not in " ".join(poll.argv)
    if exit_code:
        assert document["refusals"][0]["code"] == "dev.run_failed"
        assert "mb dev logs jobs" in document["refusals"][0]["suggestion"]


@pytest.mark.parametrize("outcome", ["running", "queued"])
def test_run_wait_times_out_without_cancelling_the_request(
    in_acme: Path, executor: FakeExecutor, monkeypatch: pytest.MonkeyPatch, outcome: str
) -> None:
    executor.run_row = json.dumps(
        {
            "run_id": "",
            "outcome": outcome,
            "rows": 0,
            "duration_ms": 0,
            "failed_step": "",
        }
    )
    clock = iter([0, 0, 0, 2, 2])
    monkeypatch.setattr("metrics_book.dev.stack.time.monotonic", lambda: next(clock))
    monkeypatch.setattr("metrics_book.dev.stack.time.sleep", lambda _: None)

    result = CliRunner().invoke(
        app, ["dev", "run", "chain", "--wait", "--timeout", "1", "--json"]
    )

    assert result.exit_code == 1, result.exception
    document = json.loads(result.stdout)
    assert document["outcome"] == outcome
    assert document["request_id"] == "12345678-1234-4234-8234-123456789abc"
    (refusal,) = document["refusals"]
    assert refusal["code"] == "dev.run_pending"
    assert refusal["field"] == "timeout"
    assert refusal["value"] == 1
    assert "mb dev logs jobs" in refusal["suggestion"]
    assert sum("request" in call.argv for call in executor.calls) == 1


@pytest.mark.parametrize("arguments", [[], ["--timeout", "0"]])
def test_run_misuse_exits_two(in_acme: Path, arguments: list[str]) -> None:
    result = CliRunner().invoke(
        app, ["dev", "run", *(["chain"] if arguments else []), *arguments]
    )
    assert result.exit_code == 2


def test_run_wait_refuses_when_status_capture_times_out(
    in_acme: Path, executor: FakeExecutor
) -> None:
    executor.status_timeout = True
    result = CliRunner().invoke(
        app, ["dev", "run", "chain", "--wait", "--timeout", "1", "--json"]
    )
    assert result.exit_code == 1, result.exception
    document = json.loads(result.stdout)
    assert document["refusals"][0]["code"] == "dev.run_pending"
    assert document["request_id"] == "12345678-1234-4234-8234-123456789abc"


def test_run_poll_failure_keeps_the_queued_request_id(
    in_acme: Path, executor: FakeExecutor
) -> None:
    executor.poll_failure = True
    result = CliRunner().invoke(app, ["dev", "run", "chain", "--wait", "--json"])
    assert result.exit_code == 1, result.exception
    document = json.loads(result.stdout)
    assert document["refusals"][0]["code"] == "dev.refused"
    assert document["request_id"] == "12345678-1234-4234-8234-123456789abc"
    assert document["outcome"] == "queued"
    assert "synthetic_poll_failure" not in result.stdout + result.stderr


@pytest.mark.parametrize("poll_output", ["null", "[]", "POLL_OUTPUT_MUST_NOT_LEAK"])
def test_run_wait_refuses_invalid_status_json_without_echoing_it(
    in_acme: Path, executor: FakeExecutor, poll_output: str
) -> None:
    executor.run_row = poll_output

    result = CliRunner().invoke(app, ["dev", "run", "chain", "--wait", "--json"])

    assert result.exit_code == 1, result.exception
    document = json.loads(result.stdout)
    assert document["request_id"] == "12345678-1234-4234-8234-123456789abc"
    (refusal,) = document["refusals"]
    assert refusal["code"] == "dev.run_status_invalid"
    assert refusal["field"] == "run_status"
    assert refusal["value"] == "invalid"
    assert refusal["rule"]
    assert refusal["suggestion"]
    assert "POLL_OUTPUT_MUST_NOT_LEAK" not in result.stdout + result.stderr
    (poll,) = [call for call in executor.calls if "node" in call.argv]
    assert poll.stdin is not None and "rows[0] ?? null" in poll.stdin


def test_capture_delivers_script_on_stdin(tmp_path: Path) -> None:
    import sys

    from metrics_book.dev.process import SubprocessExecutor

    output = SubprocessExecutor().capture(
        [sys.executable, "-I", "-c", "import sys; print(sys.stdin.read())"],
        tmp_path,
        stdin="synthetic_script",
        timeout=1,
    )
    assert output == "synthetic_script\n"


def test_capture_bounds_a_stalled_child_process(tmp_path: Path) -> None:
    import sys

    from metrics_book.dev.process import CaptureTimeoutError, SubprocessExecutor

    with pytest.raises(CaptureTimeoutError):
        SubprocessExecutor().capture(
            [sys.executable, "-I", "-c", "import time; time.sleep(10)"],
            tmp_path,
            timeout=0.05,
        )


def test_run_dry_run_reports_the_chain_without_requesting_it(
    in_acme: Path, executor: FakeExecutor
) -> None:
    result = CliRunner().invoke(app, ["dev", "run", "chain", "--dry-run", "--json"])

    assert result.exit_code == 0, result.stderr
    document = json.loads(result.stdout)
    assert document["pipeline"] == "chain"
    assert document["outcome"] == "would_run"
    assert document["run_id"] is None
    assert not any("request" in call.argv for call in executor.calls)


def test_the_jobs_copier_streams_out_of_the_jobs_container_with_compose_cp(
    in_acme: Path, executor: FakeExecutor, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.dev import stack

    asked: list[tuple[tuple[str, ...], int]] = []

    def capture_bytes(
        argv: Sequence[str], cwd: Path, env: object, *, most: int, timeout: float
    ) -> bytes:
        asked.append((tuple(argv), most))
        return b"a tar stream"

    monkeypatch.setattr(executor, "capture_bytes", capture_bytes, raising=False)
    copy = stack.jobs_copier(locate(in_acme, None), executor)
    source = "/data/kit-preview/nav/measurements.json"

    assert copy(source, 1024) == b"a tar stream"

    ((argv, most),) = asked
    assert argv[:2] == ("docker", "compose")
    # To stdout, so Docker creates nothing here. No --follow-link: a link
    # stays a link.
    assert argv[-3:] == ("cp", f"jobs:{source}", "-")
    assert most == 1024 + stack.ARCHIVE_OVERHEAD


def writing(program: str) -> tuple[str, ...]:
    return (sys.executable, "-c", f"import sys, time\n{program}")


def bytes_of(cwd: Path, program: str, *, most: int = 10, timeout: float = 60) -> bytes:
    return SubprocessExecutor().capture_bytes(
        writing(program), cwd, {}, most=most, timeout=timeout
    )


def test_a_byte_capture_keeps_stdout_up_to_its_limit(tmp_path: Path) -> None:
    assert bytes_of(tmp_path, "sys.stdout.buffer.write(b'x' * 10)") == b"x" * 10


def test_a_byte_capture_stops_a_command_that_writes_more(tmp_path: Path) -> None:
    with pytest.raises(CaptureTooLargeError):
        bytes_of(tmp_path, "while True: sys.stdout.buffer.write(b'x' * 65536)")


def test_a_byte_capture_stops_a_command_that_says_nothing(tmp_path: Path) -> None:
    with pytest.raises(CaptureTimeoutError):
        bytes_of(tmp_path, "time.sleep(600)", timeout=1)


def test_a_failed_byte_capture_withholds_what_stderr_said(tmp_path: Path) -> None:
    with pytest.raises(DevError) as failed:
        bytes_of(
            tmp_path,
            "sys.stderr.write('synthetic_environment_value'); sys.exit(3)",
        )

    assert str(failed.value) == "The local command exited with 3"
    assert "synthetic_environment_value" not in repr(vars(failed.value))


def test_a_failed_run_carries_its_steps_code_and_a_wait_can_reattach(
    in_acme: Path, executor: FakeExecutor
) -> None:
    from metrics_book.dev import stack
    from metrics_book.output.refusal import RefusalError

    executor.run_row = json.dumps(
        {
            "run_id": f"{COMMIT[:8]}-1234-4234-8234-123456789abc",
            "outcome": "failed",
            "rows": "0",
            "duration_ms": "10",
            "failed_step": "kit_preview",
            "failed_code": "kit_preview_target_unknown",
        }
    )
    workspace = locate(in_acme, None)
    request = "aaaaaaaa-1234-4234-8234-123456789abc"
    with pytest.raises(RefusalError) as raised:
        stack.run_job(
            workspace,
            executor,
            "chain",
            wait=True,
            dry_run=False,
            timeout=5,
            request_id=request,
        )
    assert raised.value.details["failed_code"] == "kit_preview_target_unknown"
    assert raised.value.details["request_id"] == request
    # Waiting for an earlier request asks for nothing new.
    assert not any("request" in call.argv for call in executor.calls)
    (poll,) = [call for call in executor.calls if "node" in call.argv]
    assert poll.argv[-1] == request
    assert poll.stdin is not None and "detail->>'code'" in poll.stdin

    with pytest.raises(RefusalError) as raised:
        stack.run_job(
            workspace,
            executor,
            "chain",
            wait=True,
            dry_run=False,
            timeout=5,
            request_id="not-a-uuid",
        )
    assert raised.value.refusals[0].code == "dev.request_id_invalid"


def test_up_sizes_jobs_and_anfra_from_the_docker_host_as_a_deployment(
    in_acme: Path, executor: FakeExecutor
) -> None:
    """The e2e and test VM stacks start through mb dev up, so they are sized by
    the same rule as a deployment, with half the Docker host as their budget."""
    result = CliRunner().invoke(app, ["dev", "up", "--json"])
    assert result.exit_code == 0, result.stderr
    host_env = in_acme / SIZING_ENV_FILE
    assert (
        host_env.read_text()
        == size(Host(16 * 1024, 8, "docker info"), deployment="dev").env_file()
    )
    ups = [call.argv for call in executor.runs() if "up" in call.argv]
    assert ups and all(str(host_env) in argv for argv in ups)
