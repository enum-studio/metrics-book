"""stack/dev/test-vm.sh run against stand-ins for docker, git and flock.

The script runs on a test VM's host; here it runs from a copy placed under a
temporary checkouts folder, with every external command it calls recorded."""

import fcntl
import json
import os
import shutil
import signal
import subprocess
import sys
import time
from collections.abc import Callable
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

import pytest

from metrics_book.checks.e2e_proofs import release_proof_environment

SHA = "a" * 40
# Each stand-in appends its argv to $STUB_LOG, one call a line.
DOCKER = """#!/bin/sh
printf 'docker %s\\n' "$*" >> "$STUB_LOG"
case "$1" in
  info)
    case "$*" in
      *NCPU*) echo "${STUB_CPUS:-16} ${STUB_MEMORY:-67430727680}" ;;
      *) echo "$STUB_DOCKER_ROOT" ;;
    esac ;;
  ps)
    case "$*" in
      *service=jobs*) [ -z "${STUB_JOBS:-}" ] || printf '%s\n' $STUB_JOBS ;;
      *)
        [ -z "${STUB_CONTAINERS:-}" ] ||
          printf '%s\n' "$STUB_CONTAINERS" | cut -d' ' -f1 ;;
    esac ;;
  inspect)
    case "$*" in
      *Config.Env*)
        if [ -n "${STUB_INSPECT_ERROR:-}" ]; then
          echo "$STUB_INSPECT_ERROR" >&2
          exit 1
        fi
        [ -z "${STUB_INSTALLED:-}" ] || echo "MB_TEST_CHECKOUTS=$STUB_INSTALLED" ;;
      "inspect --format {{.HostConfig.Memory}} "*) echo "${STUB_HELD_MEMORY:-0}" ;;
      "inspect --format {{.HostConfig.NanoCpus}} "*)
        echo "${STUB_HELD_CAPS:-0 0 0 0 0}" ;;
      # The name and the memory limit of each "name nano quota period memory".
      *) printf '%s\n' "$STUB_CONTAINERS" | cut -d' ' -f1,5 ;;
    esac ;;
  update) exit "${STUB_UPDATE_STATUS:-0}" ;;
  exec)
    case "$*" in
      *"mb dev clean"*) echo '{"ok": true}' ;;
      *"uv sync"*) ;;
      *memory.stat*) echo "${STUB_MEMORY_USED-}" ;;
      # Only a run that wrote its pid file is found.
      *"stop-run.sh"*)
        for last; do :; done
        [ -s "$last" ] && kill "$(cat "$STUB_RUN_PID")" ;;
      *"bash -c"*)
        echo ran
        if [ -n "$STUB_SLEEP" ]; then
          echo $$ > "$STUB_RUN_PID"
          previous=
          for argument; do
            [ "$previous" = run ] && pid_file=$argument
            previous=$argument
          done
          sleep "${STUB_PID_DELAY:-0}"
          echo $$ > "$pid_file"
          exec sleep "$STUB_SLEEP"
        fi
        exit "$STUB_STATUS" ;;
    esac ;;
esac
"""
GIT = """#!/bin/sh
printf 'git %s\\n' "$*" >> "$STUB_LOG"
case "$*" in
  *"remote get-url"*) exit 1 ;;
  *"cat-file"*) exit "$STUB_MISSING" ;;
  "init --quiet "*) mkdir -p "$3" ;;
esac
"""
# The outer daemon runs metrics-book-test, whose own daemon runs the demo
# (no test label), a kept stack, a test object and api test objects made
# before the labels. Settings:
#   STUB_STATE                the container's State.Running, absent, or error
#   STUB_STATE_WARNING        a CLI warning on inspect's stderr
#   STUB_OLD*, STUB_YOUNG*    creation times in Docker's formats (stamp())
#   STUB_DATA                 the volume at /var/lib/docker
#   STUB_ADDRESS_BEFORE/AFTER the bridge address before and after docker run
#   STUB_BINDS                inner containers' bind mounts, tab-separated
#   STUB_PKILL_STATUS, STUB_PGREP_STATUS  their exit statuses
#   STUB_SLOTS_PROBE          DIR:FILE, at docker run: the slot locks in DIR
#                             another process cannot take, into FILE
#   STUB_LISTING_FAILS        listing the inner networks fails
#   STUB_SYNC_STATUS          uv sync's exit status
INSTALL_DOCKER = """#!/bin/sh
printf 'docker %s\\n' "$*" >> "$STUB_LOG"
case "$*" in
  *Config.Env*) ;;
  "inspect --format {{.State.Running}} metrics-book-test")
    case "${STUB_STATE:-true}" in
      absent) echo 'Error: No such object: metrics-book-test' >&2; exit 1 ;;
      error)
        echo 'Cannot connect to the Docker daemon. Is the docker daemon running?' >&2
        exit 1 ;;
    esac
    [ -z "${STUB_STATE_WARNING:-}" ] ||
      echo 'WARNING: Error loading config file: /root/.docker/config.json' >&2
    echo "${STUB_STATE:-true}" ;;
  *'.Destination "/var/lib/docker"'*) echo "${STUB_DATA-metrics-book-test-docker}" ;;
  *'.NetworkSettings.Networks "bridge"'*)
    if grep -q '^docker run ' "$STUB_LOG"; then
      echo "${STUB_ADDRESS_AFTER-172.17.0.2}"
    else
      echo "${STUB_ADDRESS_BEFORE-172.17.0.2}"
    fi ;;
  "build "*) ;;
  "info --format "*NCPU*) echo 16 67430727680 ;;
  "run --detach "*)
    if [ -n "${STUB_SLOTS_PROBE:-}" ]; then
      for lock in "${STUB_SLOTS_PROBE%%:*}"/slot-*.lock; do
        flock --nonblock "$lock" true || echo "${lock##*/}"
      done > "${STUB_SLOTS_PROBE#*:}"
    fi ;;
  *'eq .Type "bind"'*)
    if [ -n "${STUB_BINDS+set}" ]; then
      printf '%s' "$STUB_BINDS"
    else
      printf '/demo-api\t\t\t%s/demo/cerbos\t/var/lib/docker/volumes/x\\n' \
        "$MB_TEST_CHECKOUTS"
      printf '/test-x\t%s/x\t\t/tmp/scratch/x\\n' "$MB_TEST_CHECKOUTS"
    fi ;;
  *"docker ps --format"*)
    printf 'demo-api  \\nkept-db /srv/old true\\ntest-api /srv/checkouts/x \\n' ;;
  *"docker ps --all --quiet") printf 'id1\\nid2\\nid3\\n' ;;
  *"docker ps --quiet") printf 'id1\\nid2\\n' ;;
  *PortBindings*)
    printf '%s\\n' '/demo-proxy 172.17.0.2 172.17.0.2' '/demo-api 127.0.0.1' \\
      '/scratch' ;;
  *"uv sync"*) exit "${STUB_SYNC_STATUS:-0}" ;;
  *RestartPolicy*) printf '/demo-api unless-stopped\\n/scratch no\\n' ;;
  *"pkill -TERM -x dockerd") exit "${STUB_PKILL_STATUS:-0}" ;;
  *"pgrep -x dockerd") exit "${STUB_PGREP_STATUS:-1}" ;;
  *"{{.State.Running}} demo-api") echo true ;;
  *'.Config.Labels "com.docker.compose.project"'*)
    row() { printf '%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$@"; }
    row /mb_api_test_kept-cerbos-1 "$STUB_OLD" '' '' mb_api_test_kept
    row /mb_api_test_volkept-postgres-1 "$STUB_OLD" '' '' mb_api_test_volkept
    row /mb_api_test_netkept-postgres-1 "$STUB_OLD" '' '' mb_api_test_netkept
    row /mb_api_test_kept-postgres-1 "$STUB_OLD" '' '' mb_api_test_kept true
    row /mb_e2e_kept-postgres-1 "$STUB_OLD" '' '' mb_e2e_kept true
    row /mb_api_test_old-postgres-1 "$STUB_OLD" '' '' mb_api_test_old
    row /mb_api_test_live-cerbos-1 "$STUB_YOUNG" '' '' mb_api_test_live
    row /mb_api_test_live-postgres-1 "$STUB_OLD" '' '' mb_api_test_live
    row /mb_api_test_new-postgres-1 "$STUB_OLD" /srv/x '' mb_api_test_new
    row /mb_anfra_old_warm_1 "$STUB_OLD" '' run-1 ''
    row /mb_anfra_live_warm_1 "$STUB_YOUNG" '' run-2 ''
    row /mb-repo-connection-1 "$STUB_OLD" '' '' ''
    row /mb_cerbos_old_policy_1 "$STUB_OLD" '' '' ''
    row /mb_anfra_old_1-seed "$STUB_OLD" '' '' ''
    row /mb_anfra_new_2-seed "$STUB_OLD" /srv/x '' ''
    row /mb_e2e_abc-postgres-1 "$STUB_OLD" '' '' mb_e2e_abc
    row /mb_e2e_live-postgres-1 "$STUB_YOUNG" '' '' mb_e2e_live
    row /mb_runner_test_x_gw0_cerbos "$STUB_OLD" '' '' ''
    row /preview_0123456789abcdef0123456789abcdef_gw0_cli_1_anfra "$STUB_OLD" '' '' \\
      preview_0123456789abcdef0123456789abcdef_gw0_cli_1
    row /preview_abc_gw0_cli_1_anfra "$STUB_OLD" '' '' preview_abc_gw0_cli_1
    row /mb_p12_codex_merge__x_relay_arm64_anfra "$STUB_OLD" '' '' ''
    row /mb-0123456789abcdef0123456789abcdef01234567-gw2-scanner-1 "$STUB_OLD" '' '' ''
    row /mb-short-gw2-scanner-1 "$STUB_OLD" '' '' ''
    row /mb_018301f9-api-1 "$STUB_OLD" '' '' mb_018301f9
    row /scratch "$STUB_OLD" '' '' '' ;;
  *"docker volume ls --quiet --filter dangling=true") echo v1 ;;
  # compose down --volumes would take these kept objects with their stacks.
  *"docker volume ls --filter label=docker-stack-reaper.keep=true"*)
    printf '%s\\n' mb_api_test_volkept '' ;;
  *"docker network ls --filter label=docker-stack-reaper.keep=true"*)
    echo mb_api_test_netkept ;;
  *"docker volume inspect"*)
    # CreatedAt carries the daemon's offset.
    row() { printf '%s\\t%s\\t%s\\t%s\\n' "$@"; }
    row mb_api_test_old_postgres_data "$STUB_OLD" ''
    row mb_anfra_old_warm_1 "$STUB_OLD" ''
    row mb_anfra_new_warm_2 "$STUB_OLD" /srv/x
    row mb_e2e_abc_pgdata "$STUB_OLD_EAST" ''
    row mb_e2e_live_pgdata "$STUB_YOUNG" ''
    row mb_e2e_west_pgdata "$STUB_FIVE_HOURS_WEST" ''
    row mb_e2e_kept_pgdata "$STUB_OLD" '' true
    row mb_018301f9_pgdata "$STUB_OLD" '' ;;
  *"docker network ls --quiet")
    [ -z "${STUB_LISTING_FAILS:-}" ] || exit 1
    echo n1 ;;
  *"docker network inspect"*)
    # A network's plain .Created prints as Go's time.Time.
    case "$*" in
      *'.Created.UTC.Format'*) old=$STUB_OLD_Z young=$STUB_YOUNG_Z ;;
      *) old=$STUB_OLD_GO young=$STUB_YOUNG_GO ;;
    esac
    row() { printf '%s\\t%s\\t%s\\t%s\\n' "$@"; }
    row mb_api_test_old_default "$old" ''
    row mb_api_test_live_default "$young" ''
    row mb_api_test_new_default "$old" /srv/x
    row mb-repo-connection-1 "$old" ''
    row mb-repo-connection-2 "$young" ''
    row mb_e2e_abc_default "$old" ''
    row mb_e2e_kept_default "$old" '' true
    row preview_0123456789abcdef0123456789abcdef_gw0_cli_1_default "$old" ''
    row mb_018301f9_default "$old" ''
    row bridge "$old" '' ;;
esac
"""
FLOCK = """#!/bin/sh
printf 'flock %s\\n' "$*" >> "$STUB_LOG"
[ "$1" != --unlock ] || exit "${STUB_UNLOCK_STATUS:-0}"
if [ "$1" = --nonblock ] && [ "${3:-}" = true ] &&
  [ -e "$STUB_DOCKER_ROOT/locked" ]; then
  exit 1
fi
"""
REPLACING = ("docker stop", "docker rm", "docker run")


def replaced(calls: list[str]) -> list[str]:
    return [call for call in calls if call.startswith(REPLACING)]


def stamp(hours: float, style: str = "nano", offset: int = 0) -> str:
    """A creation time that many hours ago, in one of Docker's formats: a
    container's .Created, a volume's .CreatedAt in the daemon's offset,
    seconds as migrate formats a network's, or a network's raw .Created."""
    then = datetime.now(UTC) - timedelta(hours=hours)
    if style == "offset":
        return then.astimezone(timezone(timedelta(hours=offset))).isoformat(
            timespec="seconds"
        )
    formats = {
        "nano": "%Y-%m-%dT%H:%M:%S.123456789Z",
        "seconds": "%Y-%m-%dT%H:%M:%SZ",
        "go": "%Y-%m-%d %H:%M:%S.303643503 +0000 UTC",
    }
    return then.strftime(formats[style])


def stand_in_vm(
    repo_root: Path,
    tmp_path: Path,
    *,
    status: int = 0,
    missing: int = 0,
    source: Path | None = None,
    signal_after_start: bool = False,
    docker: str = DOCKER,
    flock: str = FLOCK,
    extra: dict[str, str] | None = None,
) -> tuple[Path, dict[str, str], Path, Path]:
    """The script under a temporary checkouts folder, with stand-ins on PATH:
    the script, its environment, the checkouts folder and the call log."""
    checkouts = tmp_path / "checkouts"
    script = checkouts / "main/stack/dev/test-vm.sh"
    script.parent.mkdir(parents=True)
    shutil.copy(repo_root / "stack/dev/test-vm.sh", script)
    if source is None:
        source = tmp_path / "source.git"
        source.mkdir()
    (tmp_path / "docker-root").mkdir()
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    stand_ins = {"docker": docker, "flock": flock}
    if source == tmp_path / "source.git":
        stand_ins["git"] = GIT
    for name, body in stand_ins.items():
        (bin_dir / name).write_text(body)
        (bin_dir / name).chmod(0o755)
    log = tmp_path / "calls.log"
    bash, git_path = shutil.which("bash"), shutil.which("git")
    assert bash and git_path
    environment = {
        "PATH": f"{bin_dir}:{Path(git_path).parent}:/usr/bin:/bin",
        "HOME": str(tmp_path),
        "MB_TEST_CHECKOUTS": str(checkouts.resolve()),
        "MB_TEST_SOURCE": str(source),
        "STUB_LOG": str(log),
        "STUB_DOCKER_ROOT": str(tmp_path / "docker-root"),
        "STUB_STATUS": str(status),
        "STUB_MISSING": str(missing),
        "STUB_RUN_PID": str(tmp_path / "run.pid"),
        "STUB_SLEEP": "30" if signal_after_start else "",
        "STUB_OLD": stamp(hours=30),
        "STUB_YOUNG": stamp(hours=1),
        "STUB_OLD_Z": stamp(hours=30, style="seconds"),
        "STUB_YOUNG_Z": stamp(hours=1, style="seconds"),
        "STUB_OLD_GO": stamp(hours=30, style="go"),
        "STUB_YOUNG_GO": stamp(hours=1, style="go"),
        "STUB_OLD_EAST": stamp(hours=30, style="offset", offset=1),
        # Five hours ago is young, though its local time reads ten hours ago.
        "STUB_FIVE_HOURS_WEST": stamp(hours=5, style="offset", offset=-5),
        # What the test container holds that it cannot give back: 1 GiB.
        "STUB_MEMORY_USED": str(1024**3),
        **(extra or {}),
    }
    return script, environment, checkouts.resolve(), log


def run_vm(
    repo_root: Path,
    tmp_path: Path,
    *arguments: str,
    status: int = 0,
    missing: int = 0,
    source: Path | None = None,
    signal_after_start: bool = False,
    docker: str = DOCKER,
    extra: dict[str, str] | None = None,
) -> tuple[subprocess.CompletedProcess[str], Path, list[str]]:
    """With source, the real git clones from it; otherwise a stand-in does.
    With signal_after_start the run sleeps until the script gets TERM, which
    comes with the script's stderr closed, as after a lost ssh session."""
    script, environment, checkouts, log = stand_in_vm(
        repo_root,
        tmp_path,
        status=status,
        missing=missing,
        source=source,
        signal_after_start=signal_after_start,
        docker=docker,
        extra=extra,
    )
    bash = shutil.which("bash")
    assert bash
    if signal_after_start:
        process = subprocess.Popen(
            [bash, "-c", 'exec 2>&-; exec "$0" "$@"', bash, str(script), *arguments],
            stdout=subprocess.PIPE,
            text=True,
            env=environment,
        )
        deadline = time.monotonic() + 20
        while not (tmp_path / "run.pid").exists():
            assert time.monotonic() < deadline, "the run never started"
            time.sleep(0.05)
        process.send_signal(signal.SIGTERM)
        stdout, _ = process.communicate(timeout=20)
        result = subprocess.CompletedProcess(
            process.args, process.returncode, stdout, ""
        )
    else:
        result = subprocess.run(
            [bash, str(script), *arguments],
            capture_output=True,
            text=True,
            check=False,
            env=environment,
        )
    calls = log.read_text().splitlines() if log.exists() else []
    return result, checkouts, calls


def summary(checkouts: Path, kind: str) -> dict[str, object]:
    [found] = (checkouts / "results" / SHA).glob(f"{kind}-*/summary.json")
    document: dict[str, object] = json.loads(found.read_text())
    return document


def test_a_proof_keeps_its_results_and_hands_the_clone_to_the_reaper(
    repo_root: Path, tmp_path: Path
) -> None:
    result, checkouts, calls = run_vm(
        repo_root, tmp_path, "proof", SHA, "--", "uv", "run", "pytest", status=3
    )

    assert result.returncode == 3, result.stderr
    document = summary(checkouts, "proof")
    assert document["exit_code"] == 3
    assert document["command"] == "uv run pytest"
    free = document["free_disk_after"]
    assert isinstance(free, dict)
    assert set(free) == {"total_bytes", "free_bytes", "free_percent"}
    [results] = (checkouts / "results" / SHA).glob("proof-*")
    assert (results / "log.txt").read_text() == "ran\n"
    assert (results / "clean-after.json").read_text() == '{"ok": true}\n'
    cleans = [call for call in calls if "mb dev clean" in call]
    assert "--if-free-below 20" in cleans[0]
    assert cleans[-1].endswith(f"--checkouts {checkouts} --json")
    # The run's lock is released before the reaper looks at the clone.
    assert calls.index("flock --unlock 9") < calls.index(cleans[-1])


def test_a_proofs_output_leaves_its_errors_in_the_log(
    repo_root: Path, tmp_path: Path
) -> None:
    speaks = "echo first; echo broken >&2; echo last"
    result, checkouts, _ = run_vm(
        repo_root,
        tmp_path,
        "proof",
        SHA,
        "--",
        "uv",
        "run",
        "pytest",
        status=3,
        docker=DOCKER.replace("echo ran", speaks),
    )

    assert result.returncode == 3, result.stderr
    [results] = (checkouts / "results" / SHA).glob("proof-*")
    assert (results / "log.txt").read_text() == "first\nbroken\nlast\n"


# A daemon that runs a proof's command for real, in the clone, and gives it the
# input only when asked to, as docker exec does. Every other call to docker
# reads all the input it is given, into $STUB_TAKEN.
READING_DOCKER = DOCKER.replace(
    'case "$1" in\n',
    'case "$*" in *"bash -c"*) ;; *) cat >> "$STUB_TAKEN" ;; esac\ncase "$1" in\n',
    1,
).replace(
    "        echo ran\n",
    """        case "$*" in *--interactive*) ;; *) exec < /dev/null ;; esac
        while [ "$1" != metrics-book-test ]; do
          [ "$1" != --workdir ] || cd "$2"
          shift
        done
        shift
        exec "$@"
""",
)
# Two lines and no newline at the end, as a key file may be.
VALUE = b'{"private_key": "example-value-only-for-this-test",\n "id": "7"}'


def proof_with_input(
    repo_root: Path, tmp_path: Path, *arguments: str, given: int | None = None
) -> tuple[subprocess.CompletedProcess[bytes], Path]:
    """The script given VALUE on its standard input, or the descriptor given, with
    a setup.sh in the clone that reads all the input it gets."""
    script, environment, checkouts, _ = stand_in_vm(
        repo_root,
        tmp_path,
        docker=READING_DOCKER,
        extra={"STUB_TAKEN": str(tmp_path / "taken")},
    )
    setup = checkouts / SHA / "stack/dev/setup.sh"
    setup.parent.mkdir(parents=True)
    setup.write_text(f"#!/bin/sh\ncat >> '{tmp_path}/taken'\n")
    setup.chmod(0o755)
    bash = shutil.which("bash")
    assert bash
    command = [bash, str(script), *arguments]
    if given is not None:
        result = subprocess.run(
            command, stdin=given, capture_output=True, check=False, env=environment
        )
    else:
        result = subprocess.run(
            command, input=VALUE, capture_output=True, check=False, env=environment
        )
    return result, checkouts


def test_a_proofs_command_alone_reads_the_input_and_nothing_keeps_it(
    repo_root: Path, tmp_path: Path
) -> None:
    received = tmp_path / "received"

    result, checkouts = proof_with_input(
        repo_root,
        tmp_path,
        *("proof", "--stdin", SHA, "--", "sh", "-c", 'cat > "$0"', str(received)),
    )

    assert result.returncode == 0, result.stderr
    assert received.read_bytes() == VALUE
    received.unlink()
    assert (tmp_path / "taken").read_bytes() == b""
    [results] = (checkouts / "results" / SHA).glob("proof-*")
    assert {"log.txt", "summary.json", "summary.txt"} <= {
        kept.name for kept in results.iterdir()
    }
    # calls.log holds every command line the script started.
    written = [path for path in tmp_path.rglob("*") if path.is_file()]
    assert tmp_path / "calls.log" in written
    secret = b"example-value-only-for-this-test"
    assert [path for path in written if secret in path.read_bytes()] == []
    assert secret not in result.stdout + result.stderr


def test_a_proofs_command_reads_nothing_unless_asked(
    repo_root: Path, tmp_path: Path
) -> None:
    received = tmp_path / "received"

    result, _ = proof_with_input(
        repo_root,
        tmp_path,
        *("proof", SHA, "--", "sh", "-c", 'cat > "$0"', str(received)),
    )

    assert result.returncode == 0, result.stderr
    assert received.read_bytes() == b""


@pytest.mark.parametrize(
    ("arguments", "reason"),
    [
        (("full", "--stdin", SHA), "full runs read nothing"),
        (("release", "--stdin", SHA), "release runs read nothing"),
        (("proof", "--stdin", "--tests", SHA, "a_test.py"), "a command that reads it"),
    ],
)
def test_input_is_refused_where_no_command_reads_it(
    repo_root: Path, tmp_path: Path, arguments: tuple[str, ...], reason: str
) -> None:
    result, checkouts = proof_with_input(repo_root, tmp_path, *arguments)

    assert result.returncode == 1
    assert reason in result.stderr.decode()
    assert not (checkouts / "results").exists()


def test_input_from_a_terminal_is_refused(repo_root: Path, tmp_path: Path) -> None:
    ours, theirs = os.openpty()
    try:
        result, checkouts = proof_with_input(
            *(repo_root, tmp_path, "proof", "--stdin", SHA, "--", "cat"), given=theirs
        )
    finally:
        os.close(ours)
        os.close(theirs)

    assert result.returncode == 1
    assert "not a terminal" in result.stderr.decode()
    assert not (checkouts / "results").exists()


def test_a_full_run_writes_check_json(repo_root: Path, tmp_path: Path) -> None:
    result, checkouts, calls = run_vm(repo_root, tmp_path, "full", SHA)

    assert result.returncode == 0, result.stderr
    [results] = (checkouts / "results" / SHA).glob("full-*")
    assert (results / "check.json").read_text() == "ran\n"
    assert any("uv run mb check --all --e2e --json" in call for call in calls)


def test_a_release_run_leaves_nothing_out(repo_root: Path, tmp_path: Path) -> None:
    """A full run skips what the rotation leaves to the release."""
    result, checkouts, calls = run_vm(
        repo_root, tmp_path, "release", "--exclusive", SHA
    )

    assert result.returncode == 0, result.stderr
    [results] = (checkouts / "results" / SHA).glob("release-*")
    assert (results / "check.json").read_text() == "ran\n"
    [run] = [call for call in calls if "uv run mb check --all --e2e --json" in call]
    with patch.dict(os.environ, clear=True):
        settings = release_proof_environment()
    assert settings["MB_TEST_ROTATION"] == "all"
    for name, value in settings.items():
        assert f" {name}={value} " in run


def test_a_full_run_passes_a_lower_cpu_budget_on_to_mb_check(
    repo_root: Path, tmp_path: Path
) -> None:
    result, _, calls = run_vm(
        repo_root,
        tmp_path,
        "full",
        SHA,
        extra={"MB_CHECK_CPUS": "12"},
    )
    assert result.returncode == 0, result.stderr
    [run] = [call for call in calls if "uv run mb check --all --e2e --json" in call]
    assert "--env MB_CHECK_CPUS=12" in run


def test_a_full_run_passes_no_budget_unless_one_is_set(
    repo_root: Path, tmp_path: Path
) -> None:
    _, _, calls = run_vm(repo_root, tmp_path, "full", SHA)
    [run] = [call for call in calls if "uv run mb check --all --e2e --json" in call]
    assert "MB_CHECK_" not in run


def test_a_run_that_fails_before_its_command_still_writes_a_summary(
    repo_root: Path, tmp_path: Path
) -> None:
    result, checkouts, calls = run_vm(
        repo_root, tmp_path, "proof", SHA, "--", "true", missing=1
    )

    assert result.returncode == 1
    assert "is not in" in result.stderr
    assert summary(checkouts, "proof")["exit_code"] == 1
    missing = next(i for i, call in enumerate(calls) if "cat-file" in call)
    assert any("mb dev clean" in call for call in calls[missing:])
    assert not any("bash -c" in call for call in calls)


@pytest.mark.parametrize("sha", ["abc", "A" * 40])
def test_a_commit_that_is_not_a_full_sha_is_refused(
    repo_root: Path, tmp_path: Path, sha: str
) -> None:
    result, checkouts, _ = run_vm(repo_root, tmp_path, "full", sha)

    assert result.returncode == 1
    assert "full 40-character commit" in result.stderr
    assert not (checkouts / "results").exists()


def git(repository: Path, *arguments: str) -> str:
    return subprocess.run(
        ["git", "-C", str(repository), *arguments],
        check=True,
        capture_output=True,
        text=True,
        env={
            "PATH": "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
            "HOME": str(repository.parent),
            "GIT_AUTHOR_NAME": "Test",
            "GIT_AUTHOR_EMAIL": "test@example.com",
            "GIT_COMMITTER_NAME": "Test",
            "GIT_COMMITTER_EMAIL": "test@example.com",
            "GIT_CONFIG_NOSYSTEM": "1",
        },
    ).stdout.strip()


def test_the_clone_holds_only_the_commit_under_test_and_main(
    repo_root: Path, tmp_path: Path
) -> None:
    """The VM's source keeps history that is not public, and gitleaks_history
    scans every ref a clone has."""
    work = tmp_path / "work"
    work.mkdir()
    git(work, "init", "--quiet", "--initial-branch=main")
    git(work, "commit", "--quiet", "--allow-empty", "--message=main")
    git(work, "switch", "--quiet", "--create", "private")
    git(work, "commit", "--quiet", "--allow-empty", "--message=private history")
    private = git(work, "rev-parse", "HEAD")
    git(work, "tag", "old-release")
    git(work, "switch", "--quiet", "main")
    git(work, "switch", "--quiet", "--create", "feature")
    git(work, "commit", "--quiet", "--allow-empty", "--message=under test")
    # No ref points at the commit under test: only protocol v2 fetches it.
    sha = git(work, "rev-parse", "HEAD")
    git(work, "commit", "--quiet", "--allow-empty", "--message=after it")
    git(work, "update-ref", "refs/proofs/other", private)
    source = tmp_path / "mirror.git"
    subprocess.run(
        ["git", "clone", "--quiet", "--mirror", str(work), str(source)], check=True
    )

    result, checkouts, _ = run_vm(
        repo_root, tmp_path, "proof", sha, "--", "true", source=source
    )

    assert result.returncode == 0, result.stderr
    clone = checkouts / sha
    assert git(clone, "rev-parse", "HEAD") == sha
    assert git(clone, "for-each-ref", "--format=%(refname)").split() == [
        "refs/heads/main",
        "refs/remotes/origin/main",
    ]
    assert private not in git(clone, "log", "--all", "--format=%H").split()
    assert git(clone, "merge-base", "HEAD", "main") == git(work, "rev-parse", "main")


def test_a_run_clones_from_the_mirror_the_scripts_checkout_came_from(
    repo_root: Path, tmp_path: Path
) -> None:
    """A VM keeps its mirror where its setup put it: a run with no setting
    takes the one the scripts' own checkout was cloned from."""
    work = tmp_path / "work"
    work.mkdir()
    git(work, "init", "--quiet", "--initial-branch=main")
    git(work, "commit", "--quiet", "--allow-empty", "--message=main")
    sha = git(work, "rev-parse", "HEAD")
    source = tmp_path / "elsewhere.git"
    subprocess.run(
        ["git", "clone", "--quiet", "--mirror", str(work), str(source)], check=True
    )
    script, environment, checkouts, _ = stand_in_vm(repo_root, tmp_path, source=source)
    git(checkouts / "main", "init", "--quiet")
    git(checkouts / "main", "remote", "add", "origin", str(source))
    del environment["MB_TEST_SOURCE"]

    result = plain_run(script, environment, "proof", sha, "--", "true")

    assert result.returncode == 0, result.stderr
    assert git(checkouts / sha, "rev-parse", "HEAD") == sha


# A delay: the stop comes before the command wrote its pid file.
@pytest.mark.parametrize("pid_delay", ["0", "1"])
def test_a_run_stopped_with_no_terminal_still_stops_cleans_and_reports(
    repo_root: Path, tmp_path: Path, pid_delay: str
) -> None:
    result, checkouts, calls = run_vm(
        repo_root,
        tmp_path,
        "proof",
        SHA,
        "--",
        "true",
        signal_after_start=True,
        extra={"STUB_PID_DELAY": pid_delay},
    )

    assert result.returncode != 0
    [started] = [call for call in calls if "bash -c" in call]
    [stop] = [call for call in calls if "stop-run.sh" in call]
    # The whole tree stops, as root: the run carries the mark stop-run.sh seeks.
    mark = stop.split("stop-run.sh ")[1].split()[0]
    assert f"--env MB_TEST_RUN={mark} " in started
    assert stop.startswith("docker exec --user 0 metrics-book-test ")
    kill = calls.index(stop)
    assert any("mb dev clean" in call for call in calls[kill:])
    assert summary(checkouts, "proof")["exit_code"] != 0


def test_a_proof_past_its_limit_stops_cleans_and_says_so(
    repo_root: Path, tmp_path: Path
) -> None:
    result, checkouts, calls = run_vm(
        repo_root,
        tmp_path,
        "proof",
        "--minutes",
        "7",
        SHA,
        "--",
        "true",
        extra={"STUB_SLEEP": "30", "MB_TEST_LIMIT_SECONDS": "1"},
    )

    assert result.returncode == 124
    assert "limit of 7 minutes" in result.stderr and "--minutes" in result.stderr
    kill = next(i for i, call in enumerate(calls) if "stop-run.sh" in call)
    assert any("mb dev clean" in call for call in calls[kill:])
    found = summary(checkouts, "proof")
    assert found["exit_code"] == 124
    assert found["timed_out"] is True and found["limit_minutes"] == 7


def test_a_proof_inside_its_limit_has_the_default_ten_minutes(
    repo_root: Path, tmp_path: Path
) -> None:
    result, checkouts, _ = run_vm(
        repo_root, tmp_path, "proof", "--exclusive", SHA, "--", "true"
    )

    assert result.returncode == 0
    found = summary(checkouts, "proof")
    assert found["timed_out"] is False and found["limit_minutes"] == 10
    assert found["exclusive"] is True


@pytest.mark.parametrize("minutes", ["0", "61", "1.5", "x", "010", "-1"])
def test_minutes_outside_one_to_sixty_are_refused(
    repo_root: Path, tmp_path: Path, minutes: str
) -> None:
    result, _, calls = run_vm(
        repo_root, tmp_path, "proof", "--minutes", minutes, SHA, "--", "true"
    )

    assert result.returncode != 0 and "--minutes" in result.stderr
    assert not any("bash -c" in call for call in calls)


def test_a_full_run_has_no_limit_and_refuses_minutes(
    repo_root: Path, tmp_path: Path
) -> None:
    result, checkouts, _ = run_vm(repo_root, tmp_path, "full", SHA)
    assert result.returncode == 0
    assert summary(checkouts, "full")["limit_minutes"] is None

    refused, _, _ = run_vm(repo_root, tmp_path / "again", "full", "--minutes", "5", SHA)
    assert refused.returncode != 0 and "no limit" in refused.stderr


# flock(1) with real locks, for the slot tests: a lock on an inherited fd
# stays with the script's open file, as util-linux flock's does.
REAL_FLOCK = """#!{python}
import fcntl, os, subprocess, sys
arguments = sys.argv[1:]
with open(os.environ["STUB_LOG"], "a") as log:
    log.write("flock " + " ".join(arguments) + "\\n")
flags = fcntl.LOCK_EX
if arguments[0] == "--nonblock":
    flags |= fcntl.LOCK_NB
    arguments = arguments[1:]
target, command = arguments[0], arguments[1:]
descriptor = int(target) if target.isdigit() else os.open(target, os.O_RDONLY)
try:
    fcntl.flock(descriptor, flags)
except BlockingIOError:
    sys.exit(1)
sys.exit(subprocess.call(command) if command else 0)
"""


@pytest.mark.parametrize(
    ("cpus", "gib", "slots"),
    [
        (16, 62.8, 3),
        (12, 31.3, 2),
        (8, 64, 1),
        (64, 256, 12),
        (2, 4, 1),
        (32, 16, 1),
    ],
)
def test_the_slot_count_follows_the_hosts_cpus_and_memory(
    repo_root: Path, tmp_path: Path, cpus: int, gib: float, slots: int
) -> None:
    memory = str(int(gib * 1024**3))
    result, _, _ = run_vm(
        repo_root,
        tmp_path,
        "proof",
        SHA,
        "--",
        "true",
        extra={"STUB_CPUS": str(cpus), "STUB_MEMORY": memory},
    )

    assert result.returncode == 0, result.stderr
    assert f"took test slot 1 of {slots}" in result.stderr


def test_a_slot_count_that_is_not_a_whole_number_is_refused(
    repo_root: Path, tmp_path: Path
) -> None:
    result, _, calls = run_vm(
        repo_root, tmp_path, "proof", SHA, "--", "true", extra={"MB_TEST_SLOTS": "0"}
    )

    assert result.returncode != 0
    assert "MB_TEST_SLOTS must be a whole number from 1, not 0" in result.stderr
    assert not any("bash -c" in call for call in calls)


GIB = 1024**3
LAST = "of 16 CPUs at the lowest CPU weight, behind the host's other containers, and"


def caps(cpus: int, gib: int) -> str:
    """docker update's arguments for every CPU it may use and a memory cap."""
    memory = gib * GIB
    return f"--cpus {cpus}.000 --cpu-shares 2 --memory {memory} --memory-swap {memory}"


TEST = f"/metrics-book-test 12000000000 0 0 {40 * GIB}"


@pytest.mark.parametrize(
    ("others", "settings", "update", "said"),
    [
        # Memory limits above half the host: tests keep the other half. CPU
        # limits reserve nothing: the tests get every CPU, behind the others.
        (
            [
                f"/live-jobs 10000000000 0 0 {24 * GIB}",
                f"/live-search 8000000000 0 0 {12 * GIB}",
                "/edge 0 0 0 0",
            ],
            {},
            caps(16, 32),
            f"16.000 {LAST} 32 GiB of 64 GiB: 10 GiB for each of 3 slots",
        ),
        # Small memory limits are the reserve as they are.
        (
            [f"/live-db 0 150000 100000 {4 * GIB}"],
            {},
            caps(16, 60),
            f"16.000 {LAST} 60 GiB of 64 GiB",
        ),
        # Nothing else on the host: it still keeps 2 GiB.
        (
            [],
            {},
            caps(16, 62),
            f"16.000 {LAST} 62 GiB of 64 GiB",
        ),
        (
            [f"/live-jobs 10000000000 0 0 {24 * GIB}"],
            {"MB_TEST_RESERVE_CPUS": "4", "MB_TEST_RESERVE_GIB": "8"},
            caps(12, 56),
            f"12.000 {LAST} 56 GiB of 64 GiB",
        ),
        # Holding more than its share: the memory cap stays where it is.
        (
            [f"/live-jobs 10000000000 0 0 {24 * GIB}"],
            {"STUB_MEMORY_USED": str(50 * GIB), "STUB_HELD_MEMORY": str(56 * GIB)},
            "--cpus 16.000 --cpu-shares 2",
            "keeps its memory cap",
        ),
    ],
)
def test_the_test_container_gets_every_cpu_last_and_the_memory_the_others_leave(
    repo_root: Path,
    tmp_path: Path,
    others: list[str],
    settings: dict[str, str],
    update: str,
    said: str,
) -> None:
    extra = {
        "STUB_MEMORY": str(64 * GIB),
        "STUB_CONTAINERS": "\n".join([TEST, *others]),
        "STUB_MEMORY_USED": str(18 * GIB),
        **settings,
    }
    result, _, calls = run_vm(
        repo_root, tmp_path, "proof", SHA, "--", "true", extra=extra
    )

    assert result.returncode == 0, result.stderr
    assert f"docker update {update} metrics-book-test" in calls
    assert said in result.stderr
    # The cap is set before the run's command starts.
    started = next(i for i, call in enumerate(calls) if "bash -c" in call)
    assert calls.index(f"docker update {update} metrics-book-test") < started


@pytest.mark.parametrize(
    ("settings", "refusal"),
    [
        (
            {"MB_TEST_RESERVE_CPUS": "2.5"},
            "MB_TEST_RESERVE_CPUS must be a whole number",
        ),
        ({"MB_TEST_RESERVE_GIB": "63"}, "leaves the test container less than"),
        ({"MB_TEST_RESERVE_CPUS": "16"}, "leaves the test container less than"),
        # Never above the share: a failed update with no caps, or memory above
        # it, or CPU at more than the lowest weight, or no memory cap to keep.
        ({"STUB_UPDATE_STATUS": "1"}, "do not fit it; refusing the run"),
        (
            {
                "STUB_UPDATE_STATUS": "1",
                "STUB_HELD_CAPS": f"16000000000 0 0 {63 * GIB} 2",
            },
            "do not fit it; refusing the run",
        ),
        (
            {
                "STUB_UPDATE_STATUS": "1",
                "STUB_HELD_CAPS": f"8000000000 0 0 {40 * GIB} 0",
            },
            "at CPU shares 0, ",
        ),
        (
            {"STUB_UPDATE_STATUS": "1", "STUB_HELD_CAPS": "8000000000 0 0 0 2"},
            "do not fit it; refusing the run",
        ),
        ({"STUB_MEMORY_USED": str(63 * GIB)}, "has no memory cap to keep"),
        ({"STUB_MEMORY_USED": ""}, "has no memory cap to keep"),
    ],
)
def test_a_reserve_that_leaves_the_tests_nothing_is_refused(
    repo_root: Path, tmp_path: Path, settings: dict[str, str], refusal: str
) -> None:
    result, _, calls = run_vm(
        repo_root,
        tmp_path,
        "proof",
        SHA,
        "--",
        "true",
        extra={"STUB_MEMORY": str(64 * GIB), **settings},
    )

    assert result.returncode == 1
    assert refusal in result.stderr
    assert not any("bash -c" in call for call in calls)


@pytest.mark.parametrize(
    "held",
    [f"8000000000 0 0 {30 * GIB} 2", f"0 400000 100000 {8 * GIB} 2"],
)
def test_a_run_goes_on_under_caps_it_already_has_when_they_fit_its_share(
    repo_root: Path, tmp_path: Path, held: str
) -> None:
    extra = {
        "STUB_MEMORY": str(64 * GIB),
        "STUB_CONTAINERS": "\n".join([TEST, f"/live-jobs 10000000000 0 0 {24 * GIB}"]),
        "STUB_UPDATE_STATUS": "1",
        "STUB_HELD_CAPS": held,
    }
    result, _, calls = run_vm(
        repo_root, tmp_path, "proof", SHA, "--", "true", extra=extra
    )

    assert result.returncode == 0, result.stderr
    assert "fit it, so the run goes on under them" in result.stderr
    assert any("bash -c" in call for call in calls)


def test_runs_wait_for_a_slot_in_order_and_a_killed_run_frees_its_place(
    repo_root: Path, tmp_path: Path
) -> None:
    """One slot: A holds it, B, D and C queue in that order, D is killed while
    it waits, A is stopped, then B runs and C after it."""
    script, environment, checkouts, _ = stand_in_vm(
        repo_root,
        tmp_path,
        flock=REAL_FLOCK.format(python=sys.executable),
        extra={"MB_TEST_SLOTS": "1"},
    )
    bash = shutil.which("bash")
    assert bash
    runs: dict[str, subprocess.Popen[str]] = {}

    def start(name: str, sleep: str) -> None:
        sha = name.lower() * 40
        runs[name] = subprocess.Popen(
            [bash, str(script), "proof", sha, "--", "true"],
            stderr=(tmp_path / f"{name}.err").open("w"),
            text=True,
            env={
                **environment,
                "STUB_SLEEP": sleep,
                "STUB_RUN_PID": str(tmp_path / f"{name}.pid"),
            },
        )

    def until(check: Callable[[], bool]) -> None:
        deadline = time.monotonic() + 20
        while not check():
            assert time.monotonic() < deadline, {
                name: (tmp_path / f"{name}.err").read_text() for name in runs
            }
            time.sleep(0.05)

    def said(name: str, text: str) -> Callable[[], bool]:
        return lambda: text in (tmp_path / f"{name}.err").read_text()

    def running(name: str) -> Callable[[], bool]:
        return (tmp_path / f"{name}.pid").exists

    try:
        start("A", "30")
        until(running("A"))
        start("B", "30")
        until(said("B", "number 1 in the queue"))
        start("D", "30")
        until(said("D", "number 2 in the queue"))
        start("C", "")
        until(said("C", "number 3 in the queue"))
        runs["D"].kill()
        runs["D"].wait(timeout=20)
        until(said("C", "number 2 in the queue"))

        runs["A"].terminate()
        until(running("B"))
        assert runs["C"].poll() is None
        assert not running("C")()
        runs["B"].terminate()
        assert runs["C"].wait(timeout=20) == 0
    finally:
        for run in runs.values():
            run.kill()
            run.wait(timeout=20)

    assert "took test slot 1 of 1" in (tmp_path / "C.err").read_text()
    assert not list((checkouts / "slots/queue").iterdir())


class Runs:
    """Stand-in runs of test-vm.sh against real locks, each with its stderr
    and the pid its command writes once it runs."""

    def __init__(
        self,
        repo_root: Path,
        tmp_path: Path,
        slots: str,
        extra: dict[str, str] | None = None,
    ) -> None:
        self.tmp_path = tmp_path
        self.script, self.environment, self.checkouts, _ = stand_in_vm(
            repo_root,
            tmp_path,
            flock=REAL_FLOCK.format(python=sys.executable),
            extra={"MB_TEST_SLOTS": slots, **(extra or {})},
        )
        bash = shutil.which("bash")
        assert bash
        self.bash = bash
        self.runs: dict[str, subprocess.Popen[str]] = {}

    def start(self, name: str, *arguments: str, sleep: str = "30") -> None:
        self.runs[name] = subprocess.Popen(
            [self.bash, str(self.script), *arguments],
            stderr=(self.tmp_path / f"{name}.err").open("w"),
            text=True,
            env={
                **self.environment,
                "STUB_SLEEP": sleep,
                "STUB_RUN_PID": str(self.tmp_path / f"{name}.pid"),
            },
        )

    def proof(self, name: str, *options: str, sleep: str = "30") -> None:
        self.start(
            name, "proof", *options, name.lower() * 40, "--", "true", sleep=sleep
        )

    def err(self, name: str) -> str:
        return (self.tmp_path / f"{name}.err").read_text()

    def until(self, check: Callable[[], bool]) -> None:
        deadline = time.monotonic() + 20
        while not check():
            assert time.monotonic() < deadline, {
                name: self.err(name) for name in self.runs
            }
            time.sleep(0.05)

    def said(self, name: str, text: str) -> Callable[[], bool]:
        return lambda: text in self.err(name)

    def running(self, name: str) -> Callable[[], bool]:
        return (self.tmp_path / f"{name}.pid").exists

    def slot_free(self, slot: int) -> bool:
        with (self.checkouts / f"slots/slot-{slot}.lock").open("a") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return False
            fcntl.flock(lock, fcntl.LOCK_UN)
            return True

    def stop(self) -> None:
        for run in self.runs.values():
            run.kill()
            run.wait(timeout=20)


@pytest.mark.parametrize("options", [(), ("--exclusive",)])
def test_a_run_killed_by_its_name_leaves_no_slot_held(
    repo_root: Path, tmp_path: Path, options: tuple[str, ...]
) -> None:
    """`pkill -f` meets the shell that waits for the limit too, as it has the
    script's own command line. Its sleep lives on, and must hold nothing."""
    # Its own number, so that it never takes another test's timer for this one.
    limit = f"sleep {100_000 + os.getpid()}"
    vm = Runs(repo_root, tmp_path, "2", {"MB_TEST_LIMIT_SECONDS": limit.split()[1]})

    def timer() -> dict[int, int]:
        listed = subprocess.run(
            ["ps", "-A", "-o", "pid=,ppid=,args="],
            capture_output=True,
            text=True,
            check=True,
        ).stdout
        rows = [line.split(None, 2) for line in listed.splitlines()]
        return {int(pid): int(parent) for pid, parent, args in rows if args == limit}

    try:
        vm.proof("A", *options)
        vm.until(vm.running("A"))
        vm.until(lambda: len(timer()) == 1)
        [(left, watchdog)] = timer().items()
        assert not vm.slot_free(1)
        os.kill(watchdog, signal.SIGTERM)
        vm.runs["A"].terminate()
        vm.runs["A"].wait(timeout=20)
        assert left in timer()
        assert vm.slot_free(1)
        if options:
            assert vm.slot_free(2)
        with (vm.checkouts / f"{'a' * 40}.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    finally:
        vm.stop()
        for pid in timer():
            os.kill(pid, signal.SIGTERM)


def test_an_exclusive_run_waits_for_every_slot_and_runs_behind_it_wait_too(
    repo_root: Path, tmp_path: Path
) -> None:
    """Two slots: A holds one, E asks for the host to itself, B queues behind
    E though a slot is free; E runs once A ends, and B once E ends."""
    vm = Runs(repo_root, tmp_path, "2")
    try:
        vm.proof("A")
        vm.until(vm.running("A"))
        vm.proof("E", "--exclusive")
        vm.until(vm.said("E", "waiting for all 2 test slots to be free"))
        vm.proof("B")
        vm.until(vm.said("B", "number 2 in the queue"))
        assert not vm.running("B")()

        vm.runs["A"].terminate()
        vm.until(vm.running("E"))
        assert "took all 2 test slots" in vm.err("E")
        assert "all of it for this exclusive run" in vm.err("E")
        # E holds every slot while it runs, past B's next look at them.
        time.sleep(1.5)
        assert not vm.slot_free(1)
        assert not vm.slot_free(2)
        assert not vm.running("B")()
        vm.runs["E"].terminate()
        vm.until(vm.running("B"))
    finally:
        vm.stop()


def test_a_paused_host_holds_new_runs_and_waits_for_running_ones(
    repo_root: Path, tmp_path: Path
) -> None:
    """A runs; a pause with --wait returns only once A ends; B, started while
    paused, waits with the reason and runs once the host resumes."""
    vm = Runs(repo_root, tmp_path, "2")
    try:
        vm.proof("A")
        vm.until(vm.running("A"))
        vm.start("P", "pause", "--wait", "a measurement window")
        vm.until(vm.said("P", "runs already going finish"))
        vm.proof("B", sleep="")
        vm.until(vm.said("B", "test runs are paused (a measurement window by "))
        assert vm.runs["P"].poll() is None

        vm.runs["A"].terminate()
        assert vm.runs["P"].wait(timeout=20) == 0
        assert "every test slot is free" in vm.err("P")
        assert vm.runs["B"].poll() is None
        assert not vm.running("B")()

        vm.start("R", "resume")
        assert vm.runs["R"].wait(timeout=20) == 0
        assert vm.runs["B"].wait(timeout=20) == 0
        assert "took test slot 1 of 2" in vm.err("B")
        assert not (vm.checkouts / "slots/paused").exists()
    finally:
        vm.stop()


def test_an_exclusive_run_waits_out_a_pause_and_a_slot_held_under_another_count(
    repo_root: Path, tmp_path: Path
) -> None:
    """Two slots, but a run started under three still holds slot 3: E waits
    for it as for the pause, and runs only once both are gone."""
    vm = Runs(repo_root, tmp_path, "2")
    slots = vm.checkouts / "slots"
    slots.mkdir(parents=True, exist_ok=True)
    (slots / "paused").touch()  # empty, as a hand touch leaves it
    stray = (slots / "slot-3.lock").open("a")
    fcntl.flock(stray, fcntl.LOCK_EX)
    try:
        vm.proof("E", "--exclusive", sleep="")
        vm.until(vm.said("E", "test runs are paused (paused)"))
        (slots / "paused").unlink()
        vm.until(vm.said("E", "waiting for all 2 test slots to be free"))
        time.sleep(1.5)
        assert vm.runs["E"].poll() is None

        fcntl.flock(stray, fcntl.LOCK_UN)
        assert vm.runs["E"].wait(timeout=20) == 0
        assert "took all 2 test slots" in vm.err("E")
    finally:
        stray.close()
        vm.stop()


JOBS = "f" * 64
SCOPES = {
    "systemd": f"system.slice/docker-{JOBS}.scope",
    "cgroupfs": f"docker/{JOBS}",
}


def jobs_cgroup(
    tmp_path: Path, used_usec: int | None, layout: str = "systemd"
) -> dict[str, str]:
    """A cgroup tree holding one jobs container that has used this much CPU,
    None for none readable, and the settings that point test-vm.sh at it."""
    root = tmp_path / "cgroup"
    scope = root / SCOPES[layout]
    scope.mkdir(parents=True)
    if used_usec is not None:
        (scope / "cpu.stat").write_text(f"usage_usec {used_usec}\nuser_usec 1\n")
    return {"MB_TEST_CGROUP_ROOT": str(root), "STUB_JOBS": JOBS}


def sampled(checkouts: Path, seconds_ago: int, used_usec: int) -> None:
    """An earlier sample of the jobs container's CPU, as host_busy keeps it."""
    slots = checkouts / "slots"
    slots.mkdir(parents=True, exist_ok=True)
    then = int(time.time()) - seconds_ago
    (slots / "jobs-cpu").write_text(f"{then}\n{JOBS} {used_usec}\n")


def marked_busy(checkouts: Path, ahead: int = 590) -> Path:
    """A busy mark from earlier jobs, this many seconds from expiring."""
    slots = checkouts / "slots"
    slots.mkdir(parents=True, exist_ok=True)
    mark = slots / "jobs-busy"
    mark.write_text(f"{int(time.time()) + ahead}\n")
    return mark


def run_summary(checkouts: Path, sha: str) -> dict[str, object]:
    [found] = (checkouts / "results" / sha).glob("proof-*/summary.json")
    document: dict[str, object] = json.loads(found.read_text())
    return document


@pytest.mark.parametrize("layout", ["systemd", "cgroupfs"])
def test_while_the_hosts_jobs_run_new_runs_get_the_busy_slots_only(
    repo_root: Path, tmp_path: Path, layout: str
) -> None:
    """Three slots, and the jobs container used 2 CPUs over the last 10 s: A
    takes slot 1, B waits though two slots are free, and runs once A ends."""
    vm = Runs(repo_root, tmp_path, "3", jobs_cgroup(tmp_path, 40_000_000, layout))
    sampled(vm.checkouts, seconds_ago=10, used_usec=20_000_000)
    try:
        vm.proof("A")
        vm.until(vm.running("A"))
        assert "the host's jobs are running, so 1 may run at once" in vm.err("A")
        taken = int((vm.checkouts / "slots/jobs-cpu").read_text().split()[0])
        assert int((vm.checkouts / "slots/jobs-busy").read_text()) == taken + 600
        # 30 CPU seconds of jobs while A runs.
        stat = tmp_path / "cgroup" / SCOPES[layout] / "cpu.stat"
        stat.write_text("usage_usec 70000000\nuser_usec 1\n")
        vm.proof("B")
        vm.until(vm.said("B", "1 of 3 test slots may be used until 10 minutes"))
        time.sleep(1.5)
        assert not vm.running("B")()
        assert vm.slot_free(2)

        vm.runs["A"].terminate()
        vm.runs["A"].wait(timeout=20)
        vm.until(vm.running("B"))
        assert "took test slot 1 of 3" in vm.err("B")
        summary = run_summary(vm.checkouts, "a" * 40)
        assert summary["exclusive"] is False
        assert summary["jobs_running_at_start"] is True
        # 30 CPU seconds over the run's whole seconds, cut to tenths.
        seconds = summary["duration_seconds"]
        assert isinstance(seconds, int)
        assert seconds > 0
        expected = int(300 / seconds) / 10
        assert summary["jobs_cpus_during"] == pytest.approx(expected, abs=0.11)
    finally:
        vm.stop()


def test_the_busy_slots_count_runs_held_in_any_slot(
    repo_root: Path, tmp_path: Path
) -> None:
    """An earlier mark and no jobs container to sample: a run already in slot
    2 keeps A waiting though slot 1 is free, until it ends."""
    vm = Runs(repo_root, tmp_path, "3")
    marked_busy(vm.checkouts)
    slots = vm.checkouts / "slots"
    other = (slots / "slot-2.lock").open("a")
    fcntl.flock(other, fcntl.LOCK_EX)
    try:
        vm.proof("A", sleep="")
        vm.until(vm.said("A", "1 of 3 test slots may be used"))
        time.sleep(1.5)
        assert vm.runs["A"].poll() is None
        fcntl.flock(other, fcntl.LOCK_UN)
        assert vm.runs["A"].wait(timeout=20) == 0
        assert "so 1 may run at once" in vm.err("A")
    finally:
        other.close()
        vm.stop()


def test_an_exclusive_run_waits_for_the_hosts_jobs_to_end(
    repo_root: Path, tmp_path: Path
) -> None:
    vm = Runs(repo_root, tmp_path, "3")
    mark = marked_busy(vm.checkouts)
    try:
        vm.proof("E", "--exclusive", sleep="")
        vm.until(vm.said("E", "this exclusive run waits until 10 minutes after"))
        time.sleep(1.5)
        assert vm.runs["E"].poll() is None
        mark.unlink()
        assert vm.runs["E"].wait(timeout=20) == 0
        assert "took all 3 test slots" in vm.err("E")
        summary = run_summary(vm.checkouts, "e" * 40)
        assert summary["exclusive"] is True
        assert summary["jobs_running_at_start"] is False
        # No jobs container to sample.
        assert summary["jobs_cpus_during"] is None
    finally:
        vm.stop()


@pytest.mark.parametrize(
    ("slots", "ahead", "running"), [("1", 590, True), ("3", 3600, False)]
)
def test_the_summary_says_whether_the_jobs_were_running(
    repo_root: Path, tmp_path: Path, slots: str, ahead: int, running: bool
) -> None:
    """On a one-slot host, where no slot is held back, the jobs are still
    recorded; a mark further ahead than 10 minutes, from a clock since set
    back, counts for nothing."""
    script, environment, checkouts, _ = stand_in_vm(
        repo_root, tmp_path, extra={"MB_TEST_SLOTS": slots}
    )
    marked_busy(checkouts, ahead)
    bash = shutil.which("bash")
    assert bash
    result = subprocess.run(
        [bash, str(script), "proof", SHA, "--", "true"],
        capture_output=True,
        text=True,
        check=False,
        env=environment,
    )

    assert result.returncode == 0, result.stderr
    assert summary(checkouts, "proof")["jobs_running_at_start"] is running
    assert ("jobs are running" in result.stderr) is (running and slots != "1")


def test_a_jobs_container_whose_cpu_cannot_be_read_is_said(
    repo_root: Path, tmp_path: Path
) -> None:
    result, _, _ = run_vm(
        repo_root,
        tmp_path,
        "proof",
        SHA,
        "--",
        "true",
        extra=jobs_cgroup(tmp_path, None),
    )

    assert result.returncode == 0, result.stderr
    assert f"jobs container {JOBS} has no readable usage_usec" in result.stderr
    assert "took test slot 1 of 3" in result.stderr


@pytest.mark.parametrize(
    ("settings", "refusal"),
    [
        ({"MB_TEST_BUSY_SLOTS": "0"}, "MB_TEST_BUSY_SLOTS must be a whole number"),
        ({"MB_TEST_BUSY_CPUS": "0.5"}, "MB_TEST_BUSY_CPUS must be a whole number"),
    ],
)
def test_busy_settings_that_are_not_whole_numbers_are_refused(
    repo_root: Path, tmp_path: Path, settings: dict[str, str], refusal: str
) -> None:
    result, _, calls = run_vm(
        repo_root, tmp_path, "proof", SHA, "--", "true", extra=settings
    )

    assert result.returncode == 1
    assert refusal in result.stderr
    assert not any("bash -c" in call for call in calls)


@pytest.mark.parametrize(
    ("seconds_ago", "used_usec"),
    [
        # Under a CPU over the last 10 s.
        (10, 39_000_000),
        # No sample within the last minute, and none used over the 5 s the
        # script then waits.
        (None, None),
        # A sample from a clock since set back: as stale.
        (-3600, 39_000_000),
        # A restarted container: its CPU time starts again below the sample.
        (10, 90_000_000),
    ],
)
def test_quiet_jobs_leave_every_slot_open(
    repo_root: Path, tmp_path: Path, seconds_ago: int | None, used_usec: int | None
) -> None:
    """Two runs go at once."""
    vm = Runs(repo_root, tmp_path, "3", jobs_cgroup(tmp_path, 40_000_000))
    if seconds_ago is not None and used_usec is not None:
        sampled(vm.checkouts, seconds_ago=seconds_ago, used_usec=used_usec)
    try:
        vm.proof("A")
        vm.until(vm.running("A"))
        vm.proof("B")
        vm.until(vm.running("B"))
        assert "took test slot 2 of 3" in vm.err("B")
        assert "jobs are running" not in vm.err("A") + vm.err("B")
        assert not (vm.checkouts / "slots/jobs-busy").exists()
        sample = (vm.checkouts / "slots/jobs-cpu").read_text().splitlines()
        assert sample[1:] == [f"{JOBS} 40000000"]
    finally:
        vm.stop()


def test_a_pause_with_no_folder_set_goes_to_the_folder_this_checkout_is_in(
    repo_root: Path, tmp_path: Path
) -> None:
    script, environment, checkouts, _ = stand_in_vm(repo_root, tmp_path)
    del environment["MB_TEST_CHECKOUTS"]
    bash = shutil.which("bash")
    assert bash
    result = subprocess.run(
        [bash, str(script), "pause", "a window"],
        capture_output=True,
        text=True,
        check=False,
        env=environment,
    )

    assert result.returncode == 0, result.stderr
    assert f"new test runs in {checkouts} wait" in result.stderr
    assert (checkouts / "slots/paused").read_text().startswith("a window by ")


def plain_run(
    script: Path, environment: dict[str, str], *arguments: str
) -> subprocess.CompletedProcess[str]:
    bash = shutil.which("bash")
    assert bash
    return subprocess.run(
        [bash, str(script), *arguments],
        capture_output=True,
        text=True,
        check=False,
        env=environment,
    )


@pytest.mark.parametrize(
    "command",
    [
        ("pause", "a window"),
        ("resume",),
        ("proof", SHA, "--", "true"),
        ("clean",),
        ("migrate",),
    ],
)
def test_a_folder_other_than_the_installed_containers_is_refused(
    repo_root: Path, tmp_path: Path, command: tuple[str, ...]
) -> None:
    """The test container's runs use its own folder; MB_TEST_CHECKOUTS naming
    another, though it holds this checkout, is a queue no run waits on."""
    installed = tmp_path / "installed"
    installed.mkdir()
    script, environment, checkouts, log = stand_in_vm(
        repo_root, tmp_path, extra={"STUB_INSTALLED": str(installed)}
    )

    result = plain_run(script, environment, *command)

    assert result.returncode == 1
    assert f"the test container uses {installed}, not {checkouts}" in result.stderr
    assert not (checkouts / "slots").exists()
    assert not any(
        "bash -c" in call or "dev clean" in call
        for call in log.read_text().splitlines()
    )


@pytest.mark.parametrize(
    ("settings", "lands"),
    [
        # The installed container's folder, which holds this checkout.
        ({"STUB_INSTALLED": "checkouts"}, True),
        # No container: the folder this checkout is in.
        ({"STUB_INSPECT_ERROR": "Error: No such object: metrics-book-test"}, True),
        # A daemon that cannot answer says nothing about the folder.
        (
            {"STUB_INSPECT_ERROR": "Cannot connect to the Docker daemon"},
            False,
        ),
    ],
)
def test_with_no_folder_set_a_pause_goes_to_the_installed_containers_folder(
    repo_root: Path, tmp_path: Path, settings: dict[str, str], lands: bool
) -> None:
    if settings.get("STUB_INSTALLED"):
        settings = {"STUB_INSTALLED": str(tmp_path / "checkouts")}
    script, environment, checkouts, _ = stand_in_vm(repo_root, tmp_path, extra=settings)
    del environment["MB_TEST_CHECKOUTS"]

    result = plain_run(script, environment, "pause", "a window")

    assert (result.returncode == 0) is lands, result.stderr
    assert (checkouts / "slots/paused").exists() is lands
    if not lands:
        assert "cannot read which folder the test container uses" in result.stderr
        assert "Cannot connect to the Docker daemon" in result.stderr


def test_with_no_folder_set_a_second_clone_follows_the_installed_container(
    repo_root: Path, tmp_path: Path
) -> None:
    """A clone outside the container's folder takes its folder, and refuses,
    since the container cannot see that clone."""
    installed = tmp_path / "installed"
    installed.mkdir()
    script, environment, checkouts, _ = stand_in_vm(
        repo_root, tmp_path, extra={"STUB_INSTALLED": str(installed)}
    )
    del environment["MB_TEST_CHECKOUTS"]

    result = plain_run(script, environment, "pause", "a window")

    assert result.returncode == 1
    assert f"must be under {installed.resolve()}" in result.stderr
    assert not (installed / "slots").exists()
    assert not (checkouts / "slots").exists()


def as_root(tmp_path: Path, owner_uid: str | None = None) -> None:
    """Stand-ins for id (root) and sudo (logs each argument on a line); with
    owner_uid, stat reports that uid as the folder's owner."""
    bin_dir = tmp_path / "bin"
    stand_ins = {
        "id": '#!/bin/sh\n[ "$1" = -u ] && echo 0 && exit 0\nexec /usr/bin/id "$@"\n',
        "sudo": '#!/bin/sh\nprintf \'sudo %s\\n\' "$@" >> "$STUB_LOG"\n',
    }
    if owner_uid is not None:
        stand_ins["stat"] = f"#!/bin/sh\necho {owner_uid}\n"
    for name, body in stand_ins.items():
        (bin_dir / name).write_text(body)
        (bin_dir / name).chmod(0o755)


def test_a_command_started_as_root_runs_again_as_the_checkouts_owner(
    repo_root: Path, tmp_path: Path
) -> None:
    """Root's git refuses the owner's clones as of dubious ownership, so a run
    started as root would fail only after its wait in the queue."""
    script, environment, checkouts, log = stand_in_vm(repo_root, tmp_path)
    as_root(tmp_path)
    folder = checkouts.resolve()

    result = plain_run(
        script,
        {
            **environment,
            "MB_TEST_CHECKOUTS": f"{folder}/",
            "MB_TEST_FREE_PERCENT": "a b=c",
            "OTHER": "kept out",
        },
        "proof",
        "--exclusive",
        SHA,
        "--",
        "true",
    )

    assert result.returncode == 0, result.stderr
    arguments = [
        line.removeprefix("sudo ")
        for line in log.read_text().splitlines()
        if line.startswith("sudo ")
    ]
    assert arguments[:4] == ["-u", f"#{folder.stat().st_uid}", "--", "env"]
    assert set(arguments[4:-6]) >= {
        f"MB_TEST_CHECKOUTS={folder}/",
        "MB_TEST_FREE_PERCENT=a b=c",
    }
    assert not any(argument.startswith("OTHER") for argument in arguments)
    assert arguments[-6:] == [
        f"{folder}/main/stack/dev/test-vm.sh",
        "proof",
        "--exclusive",
        SHA,
        "--",
        "true",
    ]
    assert not (folder / "slots").exists()


def test_a_command_started_as_root_in_a_folder_root_owns_runs_as_root(
    repo_root: Path, tmp_path: Path
) -> None:
    script, environment, checkouts, log = stand_in_vm(repo_root, tmp_path)
    as_root(tmp_path, owner_uid="0")

    result = plain_run(script, environment, "pause", "a window")

    assert result.returncode == 0, result.stderr
    assert "sudo" not in log.read_text()
    assert (checkouts / "slots/paused").exists()


def test_a_folder_named_with_a_trailing_slash_is_the_same_folder(
    repo_root: Path, tmp_path: Path
) -> None:
    script, environment, checkouts, _ = stand_in_vm(
        repo_root, tmp_path, extra={"STUB_INSTALLED": f"{tmp_path}/checkouts"}
    )

    result = plain_run(
        script, {**environment, "MB_TEST_CHECKOUTS": f"{checkouts}/"}, "resume"
    )

    assert result.returncode == 0, result.stderr
    assert f"test runs in {checkouts} go on" in result.stderr


def test_install_with_no_folder_set_mounts_the_folder_its_checkout_is_in(
    repo_root: Path, tmp_path: Path
) -> None:
    script, environment, checkouts, log = stand_in_vm(
        repo_root, tmp_path, docker=INSTALL_DOCKER, extra={"STUB_STATE": "absent"}
    )
    del environment["MB_TEST_CHECKOUTS"]

    result = plain_run(script, environment, "install")

    assert result.returncode == 0, result.stderr
    [started] = [c for c in log.read_text().splitlines() if c.startswith("docker run ")]
    assert f"--env MB_TEST_CHECKOUTS={checkouts} " in started
    assert f"--volume {checkouts}:{checkouts} " in started


@pytest.mark.parametrize("command", [("pause", "a window"), ("resume",)])
def test_a_pause_or_resume_for_another_folder_is_refused(
    repo_root: Path, tmp_path: Path, command: tuple[str, ...]
) -> None:
    """A folder that does not hold this checkout is a queue no run here waits
    on: a pause there would hold nothing, a resume there free nothing."""
    other = tmp_path / "elsewhere"
    other.mkdir()
    script, environment, checkouts, _ = stand_in_vm(repo_root, tmp_path)
    slots = checkouts / "slots"
    slots.mkdir()
    (slots / "paused").write_text("a window by someone\n")
    bash = shutil.which("bash")
    assert bash
    result = subprocess.run(
        [bash, str(script), *command],
        capture_output=True,
        text=True,
        check=False,
        env={**environment, "MB_TEST_CHECKOUTS": str(other)},
    )

    assert result.returncode == 1
    assert f"must be under {other}" in result.stderr
    assert not list(other.iterdir())
    assert (slots / "paused").exists()


@pytest.mark.parametrize(
    "arguments",
    [
        ("proof", SHA, "--exclusive", "--", "true"),
        ("full", SHA, "--exclusive"),
        ("release", SHA, "--exclusive"),
        ("pause", "a window", "--wait"),
        ("pause", "--wiat"),
        ("resume", "now"),
    ],
)
def test_options_out_of_place_are_refused(
    repo_root: Path, tmp_path: Path, arguments: tuple[str, ...]
) -> None:
    result, checkouts, calls = run_vm(repo_root, tmp_path, *arguments)

    assert result.returncode == 2, result.stderr
    assert not (checkouts / "slots/paused").exists()
    assert not any("bash -c" in call for call in calls)


def test_install_stops_the_inner_stacks_cleanly_and_waits_for_them_to_return(
    repo_root: Path, tmp_path: Path
) -> None:
    """The demo runs on the test container's own daemon. Replacing the
    container must stop it as a shutdown would, so it starts again."""
    result, _, calls = run_vm(
        repo_root, tmp_path, "install", "--yes", docker=INSTALL_DOCKER
    )

    assert result.returncode == 0, result.stderr
    order = [
        next(i for i, call in enumerate(calls) if call.startswith(marker))
        for marker in (
            "docker build ",
            "docker exec --user 0 metrics-book-test pkill -TERM -x dockerd",
            "docker stop --time 60 metrics-book-test",
            "docker rm metrics-book-test",
            "docker run ",
        )
    ]
    assert order == sorted(order)
    assert not [call for call in calls if "kill" in call and "TERM" not in call]
    assert not [call for call in calls if "rm --force" in call or "rm -f" in call]
    assert "back up after 1 seconds: demo-api" in result.stderr
    assert "scratch has no restart policy" in result.stderr
    assert "it cannot keep the old one" in result.stderr


def test_install_refuses_to_stop_the_demo_without_yes(
    repo_root: Path, tmp_path: Path
) -> None:
    """Stacks that are not test objects, or are kept, go down for about a
    minute; install names them and stops nothing unless told --yes."""
    result, _, calls = run_vm(repo_root, tmp_path, "install", docker=INSTALL_DOCKER)

    assert result.returncode == 1
    assert "demo-api kept-db" in result.stderr
    assert "test-api" not in result.stderr
    assert "install --yes" in result.stderr
    assert not [
        call
        for call in calls
        if call.startswith(("docker build", "docker stop", "docker rm", "docker run"))
    ]
    assert not [call for call in calls if "pkill" in call]


def test_install_refuses_a_container_whose_data_is_not_on_the_volume(
    repo_root: Path, tmp_path: Path
) -> None:
    result, _, calls = run_vm(
        repo_root,
        tmp_path,
        "install",
        "--yes",
        docker=INSTALL_DOCKER,
        extra={"STUB_DATA": ""},
    )

    assert result.returncode == 1
    assert "not metrics-book-test-docker" in result.stderr
    assert not replaced(calls)


def test_install_says_where_the_container_moved_on_the_bridge(
    repo_root: Path, tmp_path: Path
) -> None:
    """Whatever on the host reaches the demo, such as its proxy, points at the
    container's bridge address; a new address must not pass silently, and is
    reported before the wait it would make fail."""
    result, _, calls = run_vm(
        repo_root,
        tmp_path,
        "install",
        "--yes",
        docker=INSTALL_DOCKER,
        extra={"STUB_ADDRESS_AFTER": "172.17.0.3"},
    )

    assert result.returncode == 1
    assert "was at 172.17.0.2" in result.stderr
    assert "now at 172.17.0.3" in result.stderr
    assert (
        "stay down until their stack publishes on the new address: demo-proxy."
        in result.stderr
    )
    assert "demo-api." not in result.stderr
    assert [call for call in calls if "uv sync" in call]
    assert not [call for call in calls if "{{.State.Running}} demo-api" in call]


def test_install_stops_nothing_without_a_bridge_address(
    repo_root: Path, tmp_path: Path
) -> None:
    result, _, calls = run_vm(
        repo_root,
        tmp_path,
        "install",
        "--yes",
        docker=INSTALL_DOCKER,
        extra={"STUB_ADDRESS_BEFORE": ""},
    )

    assert result.returncode == 1
    assert "no address on Docker's bridge network" in result.stderr
    assert not replaced(calls)
    assert not [call for call in calls if "pkill" in call]


def test_install_refuses_while_a_stack_binds_a_path_docker_rm_would_delete(
    repo_root: Path, tmp_path: Path
) -> None:
    """A bind source outside the mounts the new container gets lives in the
    old container's own file system. Test objects are left out."""
    checkouts = (tmp_path / "checkouts").resolve()
    binds = (
        f"/demo-api\t\t\t{checkouts}/demo/cerbos\t/srv/demo/postgres/init"
        "\t/dev/null\t/dev/shm/x\t/devices/x\n"
        "/proxy\t\t\t/etc/proxy\n"
        "/kept\t/elsewhere\ttrue\t/opt/kept\n"
        f"/test-x\t{checkouts}/x\t\t/tmp/scratch/x\n"
        f"/near\t\t\t{checkouts}-old/x\n"
    )
    result, _, calls = run_vm(
        repo_root,
        tmp_path,
        "install",
        "--yes",
        docker=INSTALL_DOCKER,
        extra={"STUB_BINDS": binds},
    )

    assert result.returncode == 1
    assert (
        "demo-api:/srv/demo/postgres/init demo-api:/dev/shm/x demo-api:/devices/x "
        "proxy:/etc/proxy kept:/opt/kept "
        f"near:{checkouts}-old/x." in result.stderr
    )
    assert "test-x" not in result.stderr
    assert not [call for call in calls if call.startswith("docker build")]
    assert not replaced(calls)


@pytest.mark.parametrize(
    ("setting", "said"),
    [
        ("STUB_PKILL_STATUS", "cannot signal the inner Docker daemon (exit 127)"),
        ("STUB_PGREP_STATUS", "cannot tell whether the inner Docker daemon stopped"),
    ],
)
def test_install_replaces_nothing_unless_the_inner_daemon_is_known_stopped(
    repo_root: Path, tmp_path: Path, setting: str, said: str
) -> None:
    """Only pgrep's exit 1 means stopped. Anything else, such as a missing
    procps, would let docker stop SIGKILL a running daemon."""
    result, _, calls = run_vm(
        repo_root,
        tmp_path,
        "install",
        "--yes",
        docker=INSTALL_DOCKER,
        extra={setting: "127"},
    )

    assert result.returncode == 1
    assert said in result.stderr
    assert not replaced(calls)
    if setting == "STUB_PGREP_STATUS":
        assert "docker restart --time 60 metrics-book-test" in result.stderr


def test_install_refuses_while_a_run_holds_a_slot(
    repo_root: Path, tmp_path: Path
) -> None:
    script, environment, checkouts, log = stand_in_vm(
        repo_root,
        tmp_path,
        docker=INSTALL_DOCKER,
        flock=REAL_FLOCK.format(python=sys.executable),
        extra={"MB_TEST_SLOTS": "2"},
    )
    (checkouts / "slots").mkdir()
    with (checkouts / "slots/slot-2.lock").open("a") as running:
        fcntl.flock(running, fcntl.LOCK_EX)
        result = plain_run(script, environment, "install", "--yes")

    assert result.returncode == 1
    assert "a run holds slot-2.lock" in result.stderr
    calls = log.read_text().splitlines()
    assert not [call for call in calls if call.startswith("docker build")]
    assert not replaced(calls)


def test_install_refuses_when_it_cannot_count_the_slots(
    repo_root: Path, tmp_path: Path
) -> None:
    """Holding no slot would let install replace the container under a run."""
    script, environment, checkouts, log = stand_in_vm(
        repo_root,
        tmp_path,
        docker=INSTALL_DOCKER,
        flock=REAL_FLOCK.format(python=sys.executable),
        extra={"MB_TEST_SLOTS": "0"},
    )
    (checkouts / "slots").mkdir()
    with (checkouts / "slots/slot-1.lock").open("a") as running:
        fcntl.flock(running, fcntl.LOCK_EX)
        result = plain_run(script, environment, "install", "--yes")

    assert result.returncode == 1
    assert "MB_TEST_SLOTS must be a whole number" in result.stderr
    assert not replaced(log.read_text().splitlines())


def test_install_goes_on_beside_runs_queued_for_a_slot_and_holds_every_slot(
    repo_root: Path, tmp_path: Path
) -> None:
    """A queued run holds its commit's lock while it waits; it is not in the
    container yet, so a paused queue does not keep install out. No run may
    take a slot while the container is replaced."""
    script, environment, checkouts, log = stand_in_vm(
        repo_root,
        tmp_path,
        docker=INSTALL_DOCKER,
        flock=REAL_FLOCK.format(python=sys.executable),
        extra={"MB_TEST_SLOTS": "2"},
    )
    held_during_run = tmp_path / "held"
    environment["STUB_SLOTS_PROBE"] = f"{checkouts}/slots:{held_during_run}"
    with (checkouts / f"{SHA}.lock").open("a") as queued:
        fcntl.flock(queued, fcntl.LOCK_EX)
        result = plain_run(script, environment, "install", "--yes")

    assert result.returncode == 0, result.stderr
    assert replaced(log.read_text().splitlines())
    assert held_during_run.read_text().split() == ["slot-1.lock", "slot-2.lock"]


def test_migrate_removes_only_old_unlabelled_test_objects(
    repo_root: Path, tmp_path: Path
) -> None:
    """Objects from before the labels go once they are six hours old. A run on
    the older scripts takes no lock and makes the same names now, so a
    younger one stays, and so does a whole api stack with any young member.
    Nothing labelled and nothing of the demo is touched."""
    result, _, calls = run_vm(repo_root, tmp_path, "migrate", docker=INSTALL_DOCKER)

    assert result.returncode == 0, result.stderr
    inner = "docker exec metrics-book-test docker "
    assert [call for call in calls if " compose " in call] == [
        f"{inner}compose --project-name mb_api_test_old down --volumes --remove-orphans"
    ]
    assert [call for call in calls if " docker rm " in call] == [
        f"{inner}rm --force --volumes {name}"
        for name in (
            "mb_anfra_old_warm_1",
            "mb-repo-connection-1",
            "mb_cerbos_old_policy_1",
            "mb_anfra_old_1-seed",
            "mb_e2e_abc-postgres-1",
            "mb_runner_test_x_gw0_cerbos",
            "preview_0123456789abcdef0123456789abcdef_gw0_cli_1_anfra",
            "mb_p12_codex_merge__x_relay_arm64_anfra",
            "mb-0123456789abcdef0123456789abcdef01234567-gw2-scanner-1",
        )
    ]
    assert [call for call in calls if "volume rm" in call] == [
        f"{inner}volume rm {name}"
        for name in (
            "mb_api_test_old_postgres_data",
            "mb_anfra_old_warm_1",
            "mb_e2e_abc_pgdata",
        )
    ]
    assert [call for call in calls if "network rm" in call] == [
        f"{inner}network rm {name}"
        for name in (
            "mb_api_test_old_default",
            "mb-repo-connection-1",
            "mb_e2e_abc_default",
            "preview_0123456789abcdef0123456789abcdef_gw0_cli_1_default",
        )
    ]
    assert "migrated" in result.stderr


def test_migrate_stops_when_a_listing_fails(repo_root: Path, tmp_path: Path) -> None:
    result, _, calls = run_vm(
        repo_root,
        tmp_path,
        "migrate",
        docker=INSTALL_DOCKER,
        extra={"STUB_LISTING_FAILS": "1"},
    )

    assert result.returncode == 1
    assert "cannot list the inner networks" in result.stderr
    assert "migrated;" not in result.stderr
    assert not [call for call in calls if "network rm" in call]


def test_a_step_of_finish_that_fails_does_not_skip_the_rest(
    repo_root: Path, tmp_path: Path
) -> None:
    """finish runs as an EXIT trap under set -e: one failing step must not
    skip the reaper, the summary or the run's exit status after it."""
    result, checkouts, calls = run_vm(
        repo_root,
        tmp_path,
        "proof",
        SHA,
        "--",
        "true",
        status=3,
        extra={"STUB_UNLOCK_STATUS": "1"},
    )

    assert result.returncode == 3, result.stderr
    assert [call for call in calls if "dev clean" in call]
    assert summary(checkouts, "proof")["exit_code"] == 3


def test_a_command_with_tabs_and_newlines_still_writes_valid_json(
    repo_root: Path, tmp_path: Path
) -> None:
    _, checkouts, _ = run_vm(
        repo_root, tmp_path, "proof", SHA, "--", "printf", "a\tb\nc\r", 'q"\\'
    )

    assert summary(checkouts, "proof")["command"] == 'printf a\tb\nc\r q"\\'


def test_every_control_character_is_escaped_in_the_summary(
    repo_root: Path, tmp_path: Path
) -> None:
    command = "".join(chr(code) for code in range(1, 32)) + "\x7f"
    _, checkouts, _ = run_vm(repo_root, tmp_path, "proof", SHA, "--", "echo", command)

    assert summary(checkouts, "proof")["command"] == f"echo {command}"


def test_a_moved_address_is_reported_even_when_uv_sync_fails(
    repo_root: Path, tmp_path: Path
) -> None:
    result, _, _ = run_vm(
        repo_root,
        tmp_path,
        "install",
        "--yes",
        docker=INSTALL_DOCKER,
        extra={"STUB_ADDRESS_AFTER": "172.17.0.3", "STUB_SYNC_STATUS": "1"},
    )

    assert result.returncode == 1
    assert "now at 172.17.0.3" in result.stderr
    assert "uv sync in" in result.stderr


def test_install_replaces_a_stopped_container_only_when_told_yes(
    repo_root: Path, tmp_path: Path
) -> None:
    """A stopped container cannot be looked inside, so its stacks' binds
    and published addresses go unchecked; install says so and stops."""
    result, _, calls = run_vm(
        repo_root,
        tmp_path,
        "install",
        docker=INSTALL_DOCKER,
        extra={"STUB_STATE": "false"},
    )

    assert result.returncode == 1
    assert "exists but is stopped" in result.stderr
    assert "install --yes" in result.stderr
    assert not replaced(calls)

    (tmp_path / "calls.log").unlink()
    for folder in ("checkouts", "bin", "docker-root", "source.git"):
        shutil.rmtree(tmp_path / folder)
    result, _, calls = run_vm(
        repo_root,
        tmp_path,
        "install",
        "--yes",
        docker=INSTALL_DOCKER,
        extra={"STUB_STATE": "false"},
    )

    assert result.returncode == 0, result.stderr
    assert [call for call in calls if call.startswith(REPLACING)] == [
        call for call in calls if call.startswith(("docker rm", "docker run"))
    ]
    # Only the new container is looked into: once it answers, then uv sync.
    assert [call for call in calls if " exec " in call and "uv sync" not in call] == [
        "docker exec metrics-book-test docker info"
    ]


def test_install_refuses_a_stopped_container_whose_data_is_not_on_the_volume(
    repo_root: Path, tmp_path: Path
) -> None:
    result, _, calls = run_vm(
        repo_root,
        tmp_path,
        "install",
        "--yes",
        docker=INSTALL_DOCKER,
        extra={"STUB_STATE": "false", "STUB_DATA": ""},
    )

    assert result.returncode == 1
    assert "not metrics-book-test-docker" in result.stderr
    assert not replaced(calls)


def test_install_starts_a_container_that_does_not_exist_yet(
    repo_root: Path, tmp_path: Path
) -> None:
    result, _, calls = run_vm(
        repo_root,
        tmp_path,
        "install",
        docker=INSTALL_DOCKER,
        extra={"STUB_STATE": "absent"},
    )

    assert result.returncode == 0, result.stderr
    assert [call for call in calls if call.startswith("docker run ")]
    # A fresh cache volume is root's until the entrypoint has started.
    ready = calls.index("docker exec metrics-book-test docker info")
    synced = next(index for index, call in enumerate(calls) if "uv sync" in call)
    assert ready < synced


def test_install_changes_nothing_when_docker_cannot_say_whether_it_exists(
    repo_root: Path, tmp_path: Path
) -> None:
    """Only "No such object" means there is no container. Any other failure
    must not look like a fresh host, where install starts without checks."""
    result, _, calls = run_vm(
        repo_root,
        tmp_path,
        "install",
        "--yes",
        docker=INSTALL_DOCKER,
        extra={"STUB_STATE": "error"},
    )

    assert result.returncode == 1
    assert "cannot inspect metrics-book-test" in result.stderr
    assert "Cannot connect to the Docker daemon" in result.stderr
    assert not [call for call in calls if call.startswith("docker build")]
    assert not replaced(calls)


@pytest.mark.parametrize("state", ["false", "absent"])
def test_a_warning_from_docker_does_not_change_what_install_sees(
    repo_root: Path, tmp_path: Path, state: str
) -> None:
    """A CLI warning on inspect's stderr must not hide a stopped container,
    which needs --yes, nor turn a missing one into an error."""
    result, _, calls = run_vm(
        repo_root,
        tmp_path,
        "install",
        docker=INSTALL_DOCKER,
        extra={"STUB_STATE": state, "STUB_STATE_WARNING": "1"},
    )

    if state == "false":
        assert result.returncode == 1
        assert "exists but is stopped" in result.stderr
        assert not replaced(calls)
    else:
        assert result.returncode == 0, result.stderr
        assert [call for call in calls if call.startswith("docker run ")]


def test_install_changes_nothing_when_docker_reports_an_unknown_state(
    repo_root: Path, tmp_path: Path
) -> None:
    result, _, calls = run_vm(
        repo_root,
        tmp_path,
        "install",
        "--yes",
        docker=INSTALL_DOCKER,
        extra={"STUB_STATE": "paused"},
    )

    assert result.returncode == 1
    assert "said 'paused'" in result.stderr
    assert not [call for call in calls if call.startswith("docker build")]
    assert not replaced(calls)


def test_a_proof_naming_test_files_is_declared_and_gets_a_receipt(
    repo_root: Path, tmp_path: Path
) -> None:
    result, checkouts, _ = run_vm(
        repo_root,
        tmp_path,
        "proof",
        "--minutes",
        "12",
        SHA,
        "--",
        "uv",
        "run",
        "--frozen",
        "pytest",
        "-q",
        "apps/cli/tests/a/test_one.py::test_x",
        "apps/cli/tests/b/test_two.py",
    )

    assert result.returncode == 0, result.stderr
    document = summary(checkouts, "proof")
    assert document["command_kind"] == "declared"
    assert document["test_files"] == 2
    [results] = (checkouts / "results" / SHA).glob("proof-*")
    text = (results / "summary.txt").read_text()
    assert "receipt: declared command, 2 test files named, 0." in text
    assert "of 12 minutes" in text
    assert "runs a script" not in result.stderr
    assert "names no test file" not in result.stderr


def test_a_proof_that_names_no_test_file_is_said_to_run_a_whole_folder(
    repo_root: Path, tmp_path: Path
) -> None:
    result, checkouts, _ = run_vm(
        repo_root, tmp_path, "proof", SHA, "--", "uv", "run", "pytest", "apps/cli/tests"
    )

    assert result.returncode == 0, result.stderr
    assert "names no test file" in result.stderr
    assert summary(checkouts, "proof")["test_files"] == 0


def test_a_script_proof_is_opaque_and_the_note_points_to_plan(
    repo_root: Path, tmp_path: Path
) -> None:
    result, checkouts, _ = run_vm(
        repo_root, tmp_path, "proof", SHA, "--", "bash", "-c", "echo hidden"
    )

    assert result.returncode == 0, result.stderr
    assert "runs a script" in result.stderr
    assert "test-vm.sh plan" in result.stderr
    document = summary(checkouts, "proof")
    assert document["command_kind"] == "opaque"
    assert document["command"] == "bash -c echo hidden"
    assert (
        "receipt: opaque command, 0 test files named"
        in (
            next((checkouts / "results" / SHA).glob("proof-*")) / "summary.txt"
        ).read_text()
    )


def test_a_full_run_is_a_suite(repo_root: Path, tmp_path: Path) -> None:
    result, checkouts, _ = run_vm(repo_root, tmp_path, "full", SHA)
    assert result.returncode == 0, result.stderr
    assert summary(checkouts, "full")["command_kind"] == "suite"


def test_plan_hands_over_to_the_planner_without_a_queue(
    repo_root: Path, tmp_path: Path
) -> None:
    script, environment, checkouts, log = stand_in_vm(repo_root, tmp_path)
    planner = checkouts / "main/apps/cli/scripts/proof_plan.py"
    planner.parent.mkdir(parents=True)
    shutil.copy(repo_root / "apps/cli/scripts/proof_plan.py", planner)
    # uv run --frozen python FILE ... runs FILE with this interpreter.
    uv = tmp_path / "bin/uv"
    uv.write_text(f'#!/bin/sh\nshift 3\nexec {sys.executable} "$@"\n')
    uv.chmod(0o755)
    bash = shutil.which("bash")
    assert bash

    result = subprocess.run(
        [bash, str(script), "plan", "--help"],
        capture_output=True,
        text=True,
        check=False,
        env=environment,
    )

    assert result.returncode == 0, result.stderr
    assert "--base" in result.stdout
    assert not log.exists() or "flock" not in log.read_text()


def test_proof_tests_runs_the_named_files_through_the_grouping_script(
    repo_root: Path, tmp_path: Path
) -> None:
    result, checkouts, calls = run_vm(
        repo_root,
        tmp_path,
        "proof",
        "--minutes",
        "30",
        "--tests",
        SHA,
        "--areas",
        "apps/cli,stack/e2e",
        "apps/cli/tests/a/test_one.py",
        "apps/api/src/b/bar.test.ts",
    )

    assert result.returncode == 0, result.stderr
    document = summary(checkouts, "proof")
    assert document["command_kind"] == "declared"
    # The script's own name is not a test file the proof names.
    assert document["test_files"] == 2
    assert document["command"] == (
        "uv run --frozen python apps/cli/scripts/proof_tests.py --areas "
        "apps/cli,stack/e2e apps/cli/tests/a/test_one.py apps/api/src/b/bar.test.ts"
    )
    assert any("apps/cli/scripts/proof_tests.py" in call for call in calls)


def test_proof_tests_needs_a_commit_and_something_to_run(
    repo_root: Path, tmp_path: Path
) -> None:
    result, _, _ = run_vm(repo_root, tmp_path, "proof", "--tests", SHA)
    assert result.returncode == 2

    (tmp_path / "f").mkdir()
    refused, _, _ = run_vm(repo_root, tmp_path / "f", "full", "--tests", SHA)
    assert refused.returncode != 0
    assert "--tests names the files of a proof" in refused.stderr
