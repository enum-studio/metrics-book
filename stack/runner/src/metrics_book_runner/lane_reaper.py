"""The only process permitted to broadcast during lane cleanup."""

import os
import platform
import signal
import sys

from metrics_book_runner.descendants import (
    ACTION_UID,
    FEED_UID,
    HANDLER_UID,
    SYNC_UID,
    pid_namespace_is_own,
    process_status,
)
from metrics_book_runner.protection import protect_process, protection_failure_message


def main() -> None:
    try:
        protect_process()
    except (OSError, AttributeError) as error:
        sys.stderr.write(protection_failure_message(error) + "\n")
        raise SystemExit(1) from None
    uid = os.getuid()
    status = process_status()
    if (
        platform.system() != "Linux"
        or len(sys.argv) != 2
        or sys.argv[1] != str(uid)
        or uid not in (1000, 1002, SYNC_UID, HANDLER_UID, ACTION_UID, FEED_UID)
        or os.getgid() != uid
        or os.getgroups()
        or set(status[b"Uid"].split()) != {str(uid).encode()}
        or set(status[b"Gid"].split()) != {str(uid).encode()}
        or status[b"NoNewPrivs"].strip() != b"1"
        or any(
            int(value, 16) for key, value in status.items() if key.startswith(b"Cap")
        )
        or not pid_namespace_is_own()
    ):
        raise SystemExit("lane_reaper_identity_refused")
    try:
        os.kill(-1, signal.SIGKILL)
    except ProcessLookupError:
        # There were no signalable peers in this namespace.
        return


if __name__ == "__main__":
    main()
