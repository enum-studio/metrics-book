"""stack/dev/test-vm.sh run against stand-ins for docker, git and flock.

The script runs on a test VM's host; here it runs from a copy placed under a
temporary checkouts folder, with every external command it calls recorded."""

import json
import shutil
import signal
import subprocess
import time
from pathlib import Path

import pytest

SHA = "a" * 40
# Each stand-in appends its argv to $STUB_LOG, one call a line.
DOCKER = """#!/bin/sh
printf 'docker %s\\n' "$*" >> "$STUB_LOG"
case "$1" in
  info) echo "$STUB_DOCKER_ROOT" ;;
  exec)
    case "$*" in
      *"mb dev clean"*) echo '{"ok": true}' ;;
      *"uv sync"*) ;;
      *"kill -TERM"*) kill "$(cat "$STUB_RUN_PID")" ;;
      *"bash -c"*)
        echo ran
        if [ -n "$STUB_SLEEP" ]; then
          echo $$ > "$STUB_RUN_PID"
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
# The outer daemon, with a test container whose inner daemon runs the demo.
# The outer daemon runs metrics-book-test, whose own daemon runs the demo
# (no test label), a kept stack, a test object and an api test stack made
# before the labels. The bridge address comes from STUB_ADDRESS_AFTER once
# the container is replaced, and the data volume from STUB_DATA.
INSTALL_DOCKER = """#!/bin/sh
printf 'docker %s\\n' "$*" >> "$STUB_LOG"
case "$*" in
  "inspect --format {{.State.Running}} metrics-book-test") echo true ;;
  *"{{range .Mounts}}"*) echo "${STUB_DATA-metrics-book-test-docker}" ;;
  *"{{.NetworkSettings.IPAddress}} metrics-book-test")
    if grep -q '^docker run ' "$STUB_LOG"; then
      echo "${STUB_ADDRESS_AFTER:-172.17.0.2}"
    else
      echo 172.17.0.2
    fi ;;
  *"docker ps --format"*)
    printf 'demo-api  \\nkept-db /srv/old true\\ntest-api /srv/checkouts/x \\n' ;;
  *"docker ps --quiet") printf 'id1\\nid2\\n' ;;
  *RestartPolicy*) printf '/demo-api unless-stopped\\n/scratch no\\n' ;;
  *"pgrep -x dockerd") exit 1 ;;
  *"{{.State.Running}} demo-api") echo true ;;
  *"docker ps --all --filter label=com.docker.compose.project"*)
    printf 'mb_api_test_old \\nmb_api_test_old \\nmb_api_test_new /srv/x\\ndemo \\n' ;;
  *"docker network ls"*)
    printf 'mb_api_test_old_default \\nmb_api_test_new_default /srv/x\\n' ;;
esac
"""
FLOCK = """#!/bin/sh
printf 'flock %s\\n' "$*" >> "$STUB_LOG"
[ "$1" != --unlock ] || exit "${STUB_UNLOCK_STATUS:-0}"
"""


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
    stand_ins = {"docker": docker, "flock": FLOCK}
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
        **(extra or {}),
    }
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
    return result, checkouts.resolve(), calls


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


def test_a_full_run_writes_check_json(repo_root: Path, tmp_path: Path) -> None:
    result, checkouts, calls = run_vm(repo_root, tmp_path, "full", SHA)

    assert result.returncode == 0, result.stderr
    [results] = (checkouts / "results" / SHA).glob("full-*")
    assert (results / "check.json").read_text() == "ran\n"
    assert any("uv run mb check --all --e2e --json" in call for call in calls)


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


def test_a_run_stopped_with_no_terminal_still_stops_cleans_and_reports(
    repo_root: Path, tmp_path: Path
) -> None:
    result, checkouts, calls = run_vm(
        repo_root, tmp_path, "proof", SHA, "--", "true", signal_after_start=True
    )

    assert result.returncode != 0
    kill = next(i for i, call in enumerate(calls) if "kill -TERM" in call)
    assert any("mb dev clean" in call for call in calls[kill:])
    assert summary(checkouts, "proof")["exit_code"] != 0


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
    assert not [
        call
        for call in calls
        if call.startswith(("docker stop", "docker rm", "docker run"))
    ]


def test_install_says_where_the_container_moved_on_the_bridge(
    repo_root: Path, tmp_path: Path
) -> None:
    """Whatever on the host reaches the demo, such as its proxy, points at the
    container's bridge address; a new address must not pass silently."""
    result, _, _ = run_vm(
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


def test_migrate_removes_only_unlabelled_api_test_stacks(
    repo_root: Path, tmp_path: Path
) -> None:
    result, _, calls = run_vm(repo_root, tmp_path, "migrate", docker=INSTALL_DOCKER)

    assert result.returncode == 0, result.stderr
    downs = [call for call in calls if " compose " in call]
    assert downs == [
        "docker exec metrics-book-test docker compose --project-name "
        "mb_api_test_old down --volumes --remove-orphans"
    ]
    removed = [call for call in calls if "network rm" in call]
    assert removed == [
        "docker exec metrics-book-test docker network rm mb_api_test_old_default"
    ]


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
