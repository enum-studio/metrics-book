import json
import subprocess
import sys
from pathlib import Path

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.ops.sync import (
    _docker_observation,
    _read_bounded_process,
    inspection_failure,
    local_status_argv,
    metadata,
    parse_local_observation,
)
from metrics_book.output.refusal import RefusalError
from metrics_book.remote import JsonValue


@pytest.mark.parametrize("rows", [1, 20])
def test_remote_rows_refuse_before_loading_credentials(rows: int) -> None:
    result = CliRunner().invoke(
        app,
        [
            "sync",
            "run",
            "customers",
            "--dry-run",
            "--preview-rows",
            str(rows),
            "--json",
        ],
    )
    assert result.exit_code == 1
    document = json.loads(result.stdout)
    refusal = document["refusals"][0]
    assert refusal == {
        "code": "sync.preview_local_only",
        "field": "preview_rows",
        "value": rows,
        "rule": "Remote previews contain no row values.",
        "suggestion": (
            "Use --preview-rows 0; bounded rows require a trusted local runner."
        ),
    }


def test_remote_local_switch_cannot_claim_trusted_runner() -> None:
    result = CliRunner().invoke(
        app, ["sync", "run", "customers", "--dry-run", "--local", "--json"]
    )
    assert result.exit_code == 2
    assert json.loads(result.stdout)["refusals"][0]["code"] == "usage"


def test_remote_status_cannot_select_local_observation() -> None:
    result = CliRunner().invoke(
        app, ["sync", "status", "customers", "--local", "--json"]
    )
    assert result.exit_code == 2
    assert json.loads(result.stdout)["refusals"][0]["code"] == "usage"


@pytest.mark.parametrize(
    "data",
    [None, [], "unexpected", {}, {"status": "queued"}, {"request_id": "synthetic"}],
)
def test_unexpected_sync_metadata_refuses(data: JsonValue) -> None:
    with pytest.raises(RefusalError) as caught:
        metadata(data)
    assert caught.value.refusals[0].code == "sync.unavailable"


def test_failed_inspection_preserves_known_worker_refusal() -> None:
    for code, expected in [
        ("sync.state_lost", "sync.state_lost"),
        ("sync.limit_exceeded", "sync.limit_exceeded"),
        # A run of an earlier release recorded it.
        ("sync_warehouse_unsupported", "sync.unavailable"),
        ("unknown", "sync.unavailable"),
    ]:
        failure = inspection_failure({"status": "failed", "code": code})
        assert failure.refusals[0].code == expected


@pytest.mark.parametrize(
    "suggestion",
    [None, "project value", "Wait for a publish from the deployed commit, then rerun."],
)
def test_status_accepts_only_the_fixed_digest_suggestion(
    suggestion: str | None,
) -> None:
    refusal = inspection_failure(
        dict(status="failed", code="sync.definition_changed", suggestion=suggestion)
    ).refusals[0]
    assert refusal.suggestion == (
        suggestion
        if suggestion == "Wait for a publish from the deployed commit, then rerun."
        else "Resolve the retained delivery before changing its binding."
    )


def test_local_status_argv_contains_only_the_validated_sync_name() -> None:
    assert local_status_argv("mb-example-jobs", "customers") == [
        "docker",
        "exec",
        "--user",
        "0:0",
        "mb-example-jobs",
        "/app/.venv/bin/python3",
        "-I",
        "-m",
        "metrics_book_runner.identity",
        "/usr/local/bin/with_secrets.sh",
        "jobs",
        "--",
        "/app/.venv/bin/python3",
        "-I",
        "-m",
        "metrics_book_runner.sync_observer",
        "customers",
    ]
    assert local_status_argv("mb-example-jobs", "x" * 63)[-1] == "x" * 63
    for name in ("../customers", "customers;id", "x" * 64, "x" * 65):
        with pytest.raises(RefusalError) as caught:
            local_status_argv("mb-example-jobs", name)
        assert caught.value.refusals[0].code == "sync.unavailable"


@pytest.mark.parametrize(
    "raw",
    [
        b"not json",
        b"[]",
        b'{"pending":true}',
        b'{"pending":1,"extracted_packages":0,"normalized_packages":0,"completed_packages":0,"bytes":0,"possible_ambiguity":false}',
        b'{"pending":false,"extracted_packages":-1,"normalized_packages":0,"completed_packages":0,"bytes":0,"possible_ambiguity":false}',
        b'{"pending":false,"extracted_packages":0,"normalized_packages":0,"completed_packages":0,"bytes":0,"possible_ambiguity":false,"rows":[{"private":"payload"}]}',
    ],
)
def test_local_status_output_must_match_metadata_schema(raw: bytes) -> None:
    with pytest.raises(RefusalError) as caught:
        parse_local_observation(raw)
    assert caught.value.refusals[0].code == "sync.unavailable"


def test_local_status_rejects_oversized_output() -> None:
    with pytest.raises(RefusalError) as caught:
        parse_local_observation(b" " * 4097)
    assert caught.value.refusals[0].code == "sync.unavailable"


def test_absent_host_configuration_keeps_remote_observation_unavailable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book.ops.sync import _host_observer

    monkeypatch.delenv("MB_SYNC_JOBS_CONTAINER", raising=False)
    monkeypatch.delenv("MB_SYNC_API_ORIGIN", raising=False)
    assert _host_observer() is None


def test_partial_host_configuration_refuses() -> None:
    from metrics_book.ops.sync import _host_observer

    with pytest.MonkeyPatch.context() as monkeypatch:
        monkeypatch.setenv("MB_SYNC_JOBS_CONTAINER", "mb-example-jobs")
        monkeypatch.delenv("MB_SYNC_API_ORIGIN", raising=False)
        with pytest.raises(RefusalError) as caught:
            _host_observer()
    assert caught.value.refusals[0].code == "sync.unavailable"


def test_local_status_output_contains_only_counts_and_states() -> None:
    result = parse_local_observation(
        b'{"pending":true,"extracted_packages":1,"normalized_packages":2,'
        b'"completed_packages":3,"bytes":4096,"possible_ambiguity":false}'
    )
    assert result == {
        "observed": True,
        "reason": None,
        "pending": True,
        "possible_ambiguity": False,
        "ambiguous": False,
        "local_packages": {
            "extracted": 1,
            "normalized": 2,
            "completed": 3,
            "bytes": 4096,
        },
    }


def test_local_status_process_has_a_deadline_and_output_bound() -> None:
    slow = subprocess.Popen(
        [sys.executable, "-c", "import time; time.sleep(1)"],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    )
    with pytest.raises(RefusalError) as timed_out:
        _read_bounded_process(slow, timeout=0.05)
    assert timed_out.value.refusals[0].field == "host_observer"
    assert isinstance(timed_out.value.refusals[0].value, str)
    assert json.loads(timed_out.value.refusals[0].value)["cause"] == "cli_timeout"
    assert slow.poll() is not None
    noisy = subprocess.Popen(
        [sys.executable, "-c", "import sys; sys.stdout.write('x' * 5000)"],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    )
    with pytest.raises(RefusalError) as oversized:
        _read_bounded_process(noisy)
    assert oversized.value.refusals[0].field == "host_observer"
    assert isinstance(oversized.value.refusals[0].value, str)
    assert json.loads(oversized.value.refusals[0].value) == {
        "cause": "output_bound",
        "limit_bytes": 4096,
        "min_bytes": 4097,
    }
    assert noisy.poll() is not None


@pytest.mark.parametrize(
    ("raw", "reason"),
    [
        (b"synthetic-secret-token\nnot an observer line\n", "unrecognized"),
        (b"sync observer refused: sync_observer_deadline\n", "sync_observer_deadline"),
        (b"sync observer refused: sync_observer_busy\n", "sync_observer_busy"),
        (b"sync observer refused: private_token\n", "unrecognized"),
        (b"sync observer refused: sync_observer_deadline\nextra\n", "unrecognized"),
        (b" sync observer refused: sync_observer_deadline\n", "unrecognized"),
        (b"sync observer refused: sync_observer_deadline\r\n", "unrecognized"),
        (b"sync observer refused: sync_observer_deadline", "unrecognized"),
        (b"sync observer refused: \xff\n", "unrecognized"),
        (b"x" * 128, "unrecognized"),
    ],
)
def test_docker_observer_surfaces_only_an_exact_allowlisted_token(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capfd: pytest.CaptureFixture[str],
    raw: bytes,
    reason: str,
) -> None:
    docker = tmp_path / "docker"
    docker.write_text(
        f"#!{sys.executable}\nimport os\nos.write(2, {raw!r})\nraise SystemExit(7)\n"
    )
    docker.chmod(0o700)
    monkeypatch.setenv("PATH", str(tmp_path))
    with pytest.raises(RefusalError) as caught:
        _docker_observation("example-jobs", "customers")
    refusal = caught.value.refusals[0]
    assert isinstance(refusal.value, str)
    assert json.loads(refusal.value) == {
        "cause": "observer_exit",
        "exit_code": 7,
        "observer_reason": reason,
    }
    assert "synthetic-secret-token" not in str(caught.value)
    assert "synthetic-secret-token" not in refusal.value
    captured = capfd.readouterr()
    assert captured.out == captured.err == ""


def test_stderr_overflow_is_drained_without_leaking(
    capfd: pytest.CaptureFixture[str],
) -> None:
    with subprocess.Popen(
        [
            sys.executable,
            "-I",
            "-c",
            "import os; os.write(2,b'x'*4096); raise SystemExit(1)",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    ) as process:
        with pytest.raises(RefusalError) as caught:
            _read_bounded_process(process)
        assert process.poll() is not None
    refusal = caught.value.refusals[0]
    assert isinstance(refusal.value, str)
    assert json.loads(refusal.value) == {
        "cause": "observer_exit",
        "exit_code": 1,
        "observer_reason": "unrecognized",
    }
    captured = capfd.readouterr()
    assert captured.out == captured.err == ""


@pytest.mark.parametrize("exit_code", [0, 1])
def test_docker_warnings_do_not_replace_the_observer_result(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capfd: pytest.CaptureFixture[str],
    exit_code: int,
) -> None:
    metadata = {
        "pending": False,
        "extracted_packages": 0,
        "normalized_packages": 0,
        "completed_packages": 0,
        "bytes": 0,
        "possible_ambiguity": False,
    }
    docker = tmp_path / "docker"
    docker.write_text(
        f"#!{sys.executable}\nimport os\n"
        "os.write(2, b'w' * 4096)\n"
        f"os.write(1, {json.dumps(metadata).encode()!r})\n"
        f"raise SystemExit({exit_code})\n"
    )
    docker.chmod(0o700)
    monkeypatch.setenv("PATH", str(tmp_path))
    if exit_code == 0:
        assert _docker_observation("example-jobs", "customers") == {
            "observed": True,
            "reason": None,
            "pending": False,
            "possible_ambiguity": False,
            "ambiguous": False,
            "local_packages": {
                "extracted": 0,
                "normalized": 0,
                "completed": 0,
                "bytes": 0,
            },
        }
    else:
        with pytest.raises(RefusalError) as caught:
            _docker_observation("example-jobs", "customers")
        refusal = caught.value.refusals[0]
        assert isinstance(refusal.value, str)
        assert json.loads(refusal.value) == {
            "cause": "observer_exit",
            "exit_code": 1,
            "observer_reason": "unrecognized",
        }
    captured = capfd.readouterr()
    assert captured.out == captured.err == ""


# A grandchild writing stdout passes the 4096-byte cap and is refused as
# output_bound first; the writing case covers the drained stderr pipe.
@pytest.mark.parametrize(
    ("stream_name", "writing"),
    [("stdout", False), ("stderr", False), ("stderr", True)],
)
def test_inherited_output_pipe_must_close(
    tmp_path: Path, stream_name: str, writing: bool
) -> None:
    # A grandchild that holds a pipe open, quiet or writing, ends in the close
    # deadline before any output is trusted.
    release = tmp_path / "release"
    descriptor = 1 if stream_name == "stdout" else 2
    child_script = "\n".join(
        [
            "import os, time",
            "from pathlib import Path",
            f"release = Path({str(release)!r})",
            "deadline = time.monotonic() + 15",
            "while not release.exists() and time.monotonic() < deadline:",
            f"    os.write({descriptor}, b'w' * 64)" if writing else "    pass",
            "    time.sleep(0.01)",
        ]
    )
    script = (
        "import subprocess,sys; "
        f"subprocess.Popen([sys.executable,'-I','-c',{child_script!r}],"
        + (
            "stderr=subprocess.DEVNULL"
            if stream_name == "stdout"
            else "stdout=subprocess.DEVNULL"
        )
        + ")"
    )
    try:
        with subprocess.Popen(
            [sys.executable, "-I", "-c", script],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        ) as process:
            with pytest.raises(RefusalError) as caught:
                _read_bounded_process(process)
            assert process.poll() is not None
            assert process.stdout is not None and process.stdout.closed
            assert process.stderr is not None and process.stderr.closed
        refusal = caught.value.refusals[0]
        assert isinstance(refusal.value, str)
        assert json.loads(refusal.value) == {"cause": "output_not_closed"}
    finally:
        release.touch()


def test_endless_stderr_writer_ends_on_the_deadline() -> None:
    with subprocess.Popen(
        [sys.executable, "-I", "-c", "import os\nwhile True: os.write(2, b'w'*1024)"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    ) as process:
        with pytest.raises(RefusalError) as caught:
            _read_bounded_process(process, timeout=0.2)
        assert process.poll() is not None
    refusal = caught.value.refusals[0]
    assert isinstance(refusal.value, str)
    assert json.loads(refusal.value)["cause"] == "cli_timeout"
