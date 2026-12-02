"""The system clipboard, for `mb secrets copy` and `--from-clipboard`.

A value reaches the clipboard through a child's stdin, never its argv, and a
detached child clears it after 45 seconds if it still holds the same value. The
child is told the value's SHA-256 on stdin too, so neither is in a process list.
"""

import hashlib
import os
import shutil
import subprocess
import sys
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import IO, Protocol

from metrics_book.secrets.errors import SecretsError

CLEAR_AFTER_SECONDS = 45
# Clipboard managers that honour this skip the entry (nspasteboard.org).
CONCEALED = "org.nspasteboard.ConcealedType"
WRITE_CONCEALED = f"""
ObjC.import('AppKit');
const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
const text = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding);
const board = $.NSPasteboard.generalPasteboard;
board.clearContents;
board.setStringForType(text, $.NSPasteboardTypeString);
board.setStringForType('', '{CONCEALED}');
"""


class NoClipboardError(SecretsError):
    """There is no clipboard to use; the message says what to do instead."""


class Clipboard(Protocol):
    def read(self) -> str: ...

    def write(self, value: str) -> None:
        """Puts the value on the clipboard, marked concealed where the system can."""
        ...

    def clear(self) -> None: ...


def digest_of(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


@dataclass(frozen=True)
class CommandClipboard:
    """A clipboard behind command line tools. Values go in by stdin only."""

    reader: tuple[str, ...]
    writer: tuple[str, ...]
    # Empty: the writer is given an empty value.
    clearer: tuple[str, ...] = ()

    def read(self) -> str:
        completed = subprocess.run(
            self.reader,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            check=False,
        )
        if completed.returncode != 0:
            raise SecretsError("The clipboard could not be read.")
        return completed.stdout

    def write(self, value: str) -> None:
        self.run(self.writer, value)

    def clear(self) -> None:
        self.run(self.clearer or self.writer, "")

    def run(self, argv: tuple[str, ...], value: str) -> None:
        # No captured output: xclip and wl-copy leave a child holding the pipes.
        completed = subprocess.run(
            argv,
            input=value,
            text=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
        if completed.returncode != 0:
            raise SecretsError("The clipboard could not be written.")


def system_clipboard() -> Clipboard:
    """The clipboard of this machine, or NoClipboardError saying what is missing."""
    if os.environ.get("SSH_CONNECTION") or os.environ.get("SSH_TTY"):
        raise NoClipboardError(
            "There is no clipboard over ssh. Run this on the machine the person is at."
        )
    if sys.platform == "darwin" and shutil.which("osascript"):
        return CommandClipboard(
            reader=("pbpaste",),
            writer=("osascript", "-l", "JavaScript", "-e", WRITE_CONCEALED),
            clearer=("pbcopy",),
        )
    if os.environ.get("WAYLAND_DISPLAY") and shutil.which("wl-copy"):
        return CommandClipboard(
            ("wl-paste", "--no-newline"), ("wl-copy",), ("wl-copy", "--clear")
        )
    if os.environ.get("DISPLAY") and shutil.which("xclip"):
        select = ("xclip", "-selection", "clipboard")
        return CommandClipboard((*select, "-o"), (*select, "-i"))
    raise NoClipboardError(
        "No clipboard tool was found. Install wl-clipboard (Wayland) or xclip (X11), "
        "or run this on the machine the person is at."
    )


def clear_if_unchanged(
    clipboard: Clipboard,
    digest: str,
    delay: float = CLEAR_AFTER_SECONDS,
    sleep: Callable[[float], None] = time.sleep,
) -> bool:
    """After the delay, clears the clipboard only if it still holds the value."""
    sleep(delay)
    if digest_of(clipboard.read()) != digest:
        return False
    clipboard.clear()
    return True


def start_clearer(digest: str, delay: float = CLEAR_AFTER_SECONDS) -> None:
    """Starts the detached child that clears the clipboard, and returns at once."""
    child = subprocess.Popen(
        # -I: no PYTHON* variable, user site directory or working directory is trusted.
        [sys.executable, "-I", "-m", "metrics_book.secrets.clipboard", str(delay)],
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
        text=True,
    )
    if child.stdin is None:
        raise SecretsError("The clipboard could not be scheduled to clear.")
    child.stdin.write(digest + "\n")
    child.stdin.close()


def clearer_main(
    arguments: list[str], stdin: IO[str], clipboard: Clipboard | None = None
) -> int:
    digest = stdin.readline().strip()
    clear_if_unchanged(clipboard or system_clipboard(), digest, float(arguments[0]))
    return 0


if __name__ == "__main__":
    sys.exit(clearer_main(sys.argv[1:], sys.stdin))
