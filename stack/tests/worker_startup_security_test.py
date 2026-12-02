"""Even shell startup hooks must wait until the root period has ended."""

import hashlib
import os
import subprocess as process
import sys
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
from pathlib import Path
from types import ModuleType

import pytest
import testkit

from metrics_book.dev.test_resources import owned_arguments


@contextmanager
def startup_cleanup(failure: BaseException | None) -> Iterator[ExitStack]:
    try:
        with ExitStack() as cleanup:
            yield cleanup
    except BaseException as cleanup_error:
        if failure is None:
            raise
        error: BaseException | None = cleanup_error
        while error is not None and error is not failure:
            failure.add_note(f"Startup cleanup failed: {error}")
            error = error.__context__


@pytest.mark.parametrize("failed", [False, True])
def test_startup_cleanup_keeps_the_test_failure_first(failed: bool) -> None:
    failure = KeyboardInterrupt("startup failed") if failed else None
    with pytest.raises(
        KeyboardInterrupt if failed else process.CalledProcessError
    ) as caught:
        try:
            if failure is not None:
                raise failure
        finally:
            with startup_cleanup(failure) as cleanup:
                for code in (91, 92):
                    cleanup.callback(
                        process.run,
                        [sys.executable, "-c", f"raise SystemExit({code})"],
                        check=True,
                    )
    if failure is not None:
        assert caught.value is failure
        assert len(failure.__notes__) == 2
        assert any("92" in note for note in failure.__notes__)
        assert any("91" in note for note in failure.__notes__)


def test_privileged_secrets_shell_runs_the_jobs_root_to_worker_path(
    subprocess: ModuleType,
    tmp_path: Path,
) -> None:
    repository = Path(__file__).resolve().parents[2]
    name = f"mb_{repository.name.lower()}_jobs_{os.getpid()}"
    suffix = hashlib.sha256(str(repository).encode()).hexdigest()[:8]
    volume_prefix = (
        f"mb_startup_{repository.name.lower()}_{suffix}_{os.getpid()}_privileged"
    )
    volumes = (volume_prefix + "_marts", volume_prefix + "_build")
    image = testkit.core_image("jobs")
    (tmp_path / "startup.sh").write_text("exit 92\n")
    created: list[str] = []
    failure: BaseException | None = None
    try:
        for volume in volumes:
            subprocess.run(
                [
                    "docker",
                    "volume",
                    "create",
                    *owned_arguments(("volume", "create"))[2:],
                    volume,
                ],
                check=True,
                capture_output=True,
                text=True,
            )
            created.append(volume)
        result = subprocess.run(
            [
                "docker",
                "run",
                *owned_arguments(("run",))[1:],
                "--rm",
                "--ulimit=core=1:1",
                f"--name={name}",
                "--network=none",
                "--memory=1536m",
                "--cpus=1",
                "--user=0:0",
                "--cap-drop=ALL",
                "--cap-add=CHOWN",
                "--cap-add=SETUID",
                "--cap-add=SETGID",
                "--cap-add=KILL",
                "--cap-add=SETPCAP",
                "--security-opt=no-new-privileges",
                "--read-only",
                "--env=MB_SECRETS_PROVIDER=env",
                "--env=BASH_ENV=/probe/startup.sh",
                "--env",
                "BASH_FUNC_set%%",
                f"--volume={tmp_path}:/probe:ro",
                f"--volume={volumes[0]}:/data/marts",
                f"--volume={volumes[1]}:/data/build",
                "--entrypoint=/usr/local/bin/with_secrets.sh",
                image,
                "jobs",
                "--",
                "/app/.venv/bin/python3",
                "-I",
                "-c",
                "import os,sys; assert os.geteuid()==1001; "
                "assert os.stat('/data/marts').st_mode & 0o7777 == 0o3770; "
                "assert sys.argv[1:]==['two words']; "
                "status=open('/proc/self/status').read(); "
                "assert 'CapAmb:\\t00000000000000e0' in status",
                "two words",
            ],
            env={
                "PATH": os.environ["PATH"],
                "HOME": os.environ["HOME"],
                "BASH_FUNC_set%%": "() { exit 93; }",
            },
            check=False,
            capture_output=True,
            text=True,
            timeout=20,
        )
        assert result.returncode == 0, result.stderr
    except BaseException as error:
        failure = error
        raise
    finally:
        with startup_cleanup(failure) as cleanup:
            if created:
                cleanup.callback(
                    subprocess.run,
                    ["docker", "volume", "rm", *created],
                    capture_output=True,
                    check=True,
                    text=True,
                )
            cleanup.callback(
                subprocess.run,
                ["docker", "rm", "--force", name],
                capture_output=True,
                check=False,
            )


@pytest.mark.parametrize("service", ("jobs", "serve_init"))
def test_jobs_drops_root_before_a_project_shell_startup_file(
    subprocess: ModuleType, tmp_path: Path, service: str
) -> None:
    repository = Path(__file__).resolve().parents[2]
    suffix = hashlib.sha256(str(repository).encode()).hexdigest()[:8]
    name = f"mb_startup_{repository.name.lower()}_{suffix}_{os.getpid()}_{service}"
    image = testkit.core_image("jobs")
    tmp_path.chmod(0o777)
    (tmp_path / "startup.sh").write_text('printf "%s\\n" "$EUID" >> /probe/uids\n')
    (tmp_path / "python3").write_text('#!/bin/bash\nexec /app/.venv/bin/python3 "$@"\n')
    (tmp_path / "python3").chmod(0o755)
    volume = name + "_marts"
    subprocess.run(
        [
            "docker",
            "volume",
            "create",
            *owned_arguments(("volume", "create"))[2:],
            volume,
        ],
        check=True,
        capture_output=True,
        text=True,
    )
    try:
        completed = subprocess.run(
            [
                "docker",
                "run",
                *owned_arguments(("run",))[1:],
                "--rm",
                "--ulimit=core=1:1",
                f"--name={name}",
                "--user=0:0",
                "--cap-drop=ALL",
                "--cap-add=SETUID",
                "--cap-add=SETGID",
                "--cap-add=KILL",
                "--cap-add=SETPCAP",
                "--cap-add=CHOWN",
                "--security-opt=no-new-privileges",
                "--read-only",
                "--env=MB_SECRETS_PROVIDER=env",
                "--env=BASH_ENV=/probe/startup.sh",
                "--env=PATH=/probe:/app/.venv/bin:/usr/local/bin:/usr/bin:/bin",
                f"--volume={tmp_path}:/probe",
                f"--volume={volume}:/data/marts",
                *(
                    ["--entrypoint=/app/.venv/bin/python3"]
                    if service == "serve_init"
                    else []
                ),
                image,
                *(
                    [
                        "-I",
                        "-m",
                        "metrics_book_runner.identity",
                        "--unprivileged",
                        "/usr/local/bin/with_secrets.sh",
                        "serve_init",
                        "--",
                    ]
                    if service == "serve_init"
                    else []
                ),
                "python3",
                "-c",
                "pass",
            ],
            check=False,
            capture_output=True,
            text=True,
            timeout=15,
        )
        assert completed.returncode == 0, completed.stderr
        uids = tmp_path / "uids"
        observed = uids.read_text().splitlines()
        assert observed == ["1001"]
        entrypoint = repository / "stack/secrets/with_secrets.sh"
        assert entrypoint.read_text().splitlines()[0] == "#!/bin/bash -p"
    finally:
        with ExitStack() as cleanup:
            cleanup.callback(
                subprocess.run,
                ["docker", "volume", "rm", volume],
                capture_output=True,
                check=True,
                text=True,
            )
            cleanup.callback(
                subprocess.run,
                ["docker", "rm", "--force", name],
                capture_output=True,
                check=False,
            )
