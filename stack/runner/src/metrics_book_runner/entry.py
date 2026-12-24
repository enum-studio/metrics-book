"""Protect the console process before importing the runner."""

import json
import os
import signal
import subprocess
import sys
from collections.abc import Mapping
from types import FrameType
from typing import NoReturn

from metrics_book_runner.descendants import ACTION_UID, SYNC_UID
from metrics_book_runner.identity import secure_shared_stores, worker_command
from metrics_book_runner.protection import (
    drop_core_dumps,
    protect_process,
    protection_failure_message,
    read_private_json,
    read_sync_credentials,
    watch_lane_parent,
)

try:
    if sys.platform == "linux" and os.geteuid() == 0:
        drop_core_dumps()
        secure_shared_stores()
        os.execv(
            "/usr/bin/setpriv",
            worker_command([sys.executable, "-I", sys.argv[0], *sys.argv[1:]]),
        )
    if sys.platform == "linux" and os.geteuid() in (1000, 1001):
        os.umask(0o002)
    if sys.platform == "linux" and os.geteuid() in (SYNC_UID, ACTION_UID):
        from metrics_book_runner.protection import protect_sync_process

        protect_sync_process(os.geteuid())
    protect_process()
except (OSError, AttributeError) as error:
    sys.stderr.write(protection_failure_message(error) + "\n")
    raise SystemExit(1) from None

if sys.argv[-2:-1] == ["--mb-sync-credentials-fd"]:
    try:
        os.environ.update(
            read_sync_credentials(
                int(sys.argv[-1]),
                worker=True,
                action=os.environ.get("MB_LANE") == "actions",
            )
        )
        del sys.argv[-2:]
    except (OSError, ValueError, TypeError, OverflowError):
        from metrics_book.output.codes import SYNC_CREDENTIALS_INVALID

        sys.stderr.write(
            json.dumps(
                {
                    "code": SYNC_CREDENTIALS_INVALID,
                    "field": "sync.credentials.pipe",
                    "value": "invalid",
                    "rule": "A private pipe must carry bounded JSON credentials",
                    "suggestion": "Restart through the protected mbr supervisor.",
                }
            )
            + "\n"
        )
        raise SystemExit(1) from None


MAX_LANE_ARGUMENT_BYTES = 65536


def refuse_lane_arguments(encoded_bytes: int | None = None) -> NoReturn:
    from metrics_book.output.codes import LANE_ARGUMENTS_INVALID

    sys.stderr.write(
        json.dumps(
            {
                "code": LANE_ARGUMENTS_INVALID,
                "field": "lane.arguments.pipe",
                "value": "invalid" if encoded_bytes is None else encoded_bytes,
                "rule": "A private pipe must carry a JSON list of strings "
                "of at most 65536 bytes",
                "suggestion": (
                    "Restart through the protected mbr console."
                    if encoded_bytes is None
                    else "Pass job arguments of at most 65536 encoded bytes"
                ),
            }
        )
        + "\n"
    )
    raise SystemExit(1)


def launch_lane(environment: Mapping[str, str]) -> NoReturn:
    payload = json.dumps(sys.argv[1:]).encode()
    if len(payload) > MAX_LANE_ARGUMENT_BYTES:
        refuse_lane_arguments(len(payload))
    reader_fd, writer_fd = os.pipe()
    life_reader_fd, life_writer_fd = os.pipe()
    with (
        os.fdopen(reader_fd, "rb") as reader,
        os.fdopen(writer_fd, "wb") as writer,
        os.fdopen(life_reader_fd, "rb") as life_reader,
        os.fdopen(life_writer_fd, "wb"),
    ):
        child = subprocess.Popen(
            [
                sys.executable,
                "-I",
                "-m",
                "metrics_book_runner.entry",
                "--mb-lane-arguments-fd",
                str(reader.fileno()),
                "--mb-lane-lifeline-fd",
                str(life_reader.fileno()),
            ],
            pass_fds=(reader.fileno(), life_reader.fileno()),
            env=environment,
            process_group=0,
        )
        reader.close()
        life_reader.close()

        def forward(signum: int, frame: FrameType | None) -> None:
            try:
                child.send_signal(signum)
            except ProcessLookupError:
                return

        handlers = {
            sig: signal.signal(sig, forward)
            for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP, signal.SIGQUIT)
        }
        try:
            try:
                with writer:
                    writer.write(payload)
            except BrokenPipeError:
                status = child.wait()
            except BaseException:
                child.kill()
                child.wait()
                raise
            else:
                status = child.wait()
        finally:
            for sig, handler in handlers.items():
                signal.signal(sig, handler)
    raise SystemExit(128 - status if status < 0 else status)


def main() -> None:
    arguments = None
    if sys.argv[1:2] == ["--mb-lane-arguments-fd"]:
        try:
            if (
                "MB_LANE" not in os.environ
                or len(sys.argv) != 5
                or sys.argv[3] != "--mb-lane-lifeline-fd"
            ):
                raise ValueError("lane_arguments_parent")
            arguments_fd, life_fd = int(sys.argv[2]), int(sys.argv[4])
            if arguments_fd == life_fd:
                raise ValueError("lane_lifeline_pipe")
            received = read_private_json(
                arguments_fd, MAX_LANE_ARGUMENT_BYTES, worker=True
            )
            if not isinstance(received, list) or any(
                not isinstance(value, str) for value in received
            ):
                raise ValueError("lane_arguments_input")
            watch_lane_parent(life_fd)
            arguments = received
        except (OSError, ValueError, TypeError, OverflowError):
            refuse_lane_arguments()
    from metrics_book_runner.cli import app
    from metrics_book_runner.lane_environment import CONSOLE_ENTRY

    token = CONSOLE_ENTRY.set(True)
    try:
        app(args=arguments)
    finally:
        CONSOLE_ENTRY.reset(token)


if __name__ == "__main__":
    main()
