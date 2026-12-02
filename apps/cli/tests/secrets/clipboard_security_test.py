"""The clipboard holds a value for 45 seconds at most, and no process list shows it."""

import io
import subprocess
import sys

import pytest
from secrets_support import VALUE, FakeClipboard

from metrics_book.secrets import clipboard
from metrics_book.secrets.clipboard import (
    CommandClipboard,
    NoClipboardError,
    clear_if_unchanged,
    clearer_main,
    digest_of,
    start_clearer,
    system_clipboard,
)


def test_the_clipboard_is_cleared_after_the_delay_when_it_is_unchanged() -> None:
    board = FakeClipboard(VALUE)
    waited: list[float] = []

    assert clear_if_unchanged(board, digest_of(VALUE), 45, waited.append)

    assert (waited, board.text) == ([45], "")


def test_a_clipboard_the_person_has_since_changed_is_left_alone() -> None:
    board = FakeClipboard("something the person copied after")

    assert not clear_if_unchanged(board, digest_of(VALUE), 0, lambda _: None)

    assert board.text == "something the person copied after"


def test_the_clearing_child_is_detached_and_is_told_the_digest_on_stdin_only(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seen: dict[str, object] = {}
    written: list[str] = []

    class Pipe:
        def write(self, text: str) -> None:
            written.append(text)

        def close(self) -> None:
            pass

    class Child:
        def __init__(self, argv: list[str], **named: object) -> None:
            seen.update(argv=argv, **named)
            self.stdin = Pipe()

    monkeypatch.setattr(subprocess, "Popen", Child)

    start_clearer(digest_of(VALUE), 45)

    assert seen["start_new_session"] is True
    assert seen["stdin"] == subprocess.PIPE
    argv = seen["argv"]
    # Isolated: no PYTHON* variable, user site or working directory is trusted.
    assert argv.index("-I") < argv.index("-m")  # type: ignore[attr-defined]
    assert digest_of(VALUE) not in " ".join(seen["argv"])  # type: ignore[arg-type]
    assert VALUE not in " ".join(seen["argv"])  # type: ignore[arg-type]
    assert written == [digest_of(VALUE) + "\n"]


def test_the_clearing_child_reads_the_digest_and_clears_a_matching_clipboard() -> None:
    board = FakeClipboard(VALUE)

    clearer_main(["0"], io.StringIO(digest_of(VALUE) + "\n"), board)

    assert board.text == ""


def test_a_value_reaches_the_clipboard_tool_by_stdin_and_never_by_argv(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[dict[str, object]] = []

    def run(argv: tuple[str, ...], **named: object) -> subprocess.CompletedProcess[str]:
        calls.append({"argv": argv, **named})
        return subprocess.CompletedProcess(argv, 0)

    monkeypatch.setattr(subprocess, "run", run)

    CommandClipboard(("pbpaste",), ("osascript", "-e", "script")).write(VALUE)

    assert calls[0]["input"] == VALUE
    assert VALUE not in " ".join(calls[0]["argv"])  # type: ignore[arg-type]


def test_the_mac_writer_marks_the_value_concealed() -> None:
    assert "org.nspasteboard.ConcealedType" in clipboard.WRITE_CONCEALED


@pytest.mark.parametrize("variable", ["SSH_CONNECTION", "SSH_TTY"])
def test_there_is_no_clipboard_over_ssh(
    monkeypatch: pytest.MonkeyPatch, variable: str
) -> None:
    monkeypatch.setenv(variable, "1")

    with pytest.raises(NoClipboardError, match="ssh"):
        system_clipboard()


def test_linux_without_a_tool_is_refused_with_what_to_install(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for variable in ("SSH_CONNECTION", "SSH_TTY"):
        monkeypatch.delenv(variable, raising=False)
    monkeypatch.setattr(clipboard.sys, "platform", "linux")
    monkeypatch.setattr(clipboard.shutil, "which", lambda _: None)

    with pytest.raises(NoClipboardError, match="wl-clipboard"):
        system_clipboard()


def test_the_clearing_child_still_starts_in_isolated_mode() -> None:
    started = subprocess.run(
        [sys.executable, "-I", "-c", "import metrics_book.secrets.clipboard"],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        check=False,
    )

    assert started.returncode == 0, started.stderr
