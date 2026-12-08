"""What the brand tests share: a project on disk, and small images to put in it."""

import signal
import struct
import zlib
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from pathlib import Path

from typer.testing import CliRunner

from metrics_book.brand.svg import clean_svg
from metrics_book.cli import app
from metrics_book.palettes.resolve import resolve

STACK = """\
format: 2
name: acme
core: 0.1.0
warehouse:
  type: duckdb
  settings: {}
secrets:
  provider: sops
schedules: []
search:
  provider: openai
  model: text-embedding-3-large
checks:
  off: []
"""
SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}">{body}</svg>'
BAR = '<rect width="10" height="10" fill="#2a78d6"/>'
HARBOR = resolve("harbor")


def svg(width: int = 10, height: int = 10, body: str = BAR) -> bytes:
    return clean_svg(SVG.format(w=width, h=height, body=body).encode())


def chunk(kind: bytes, body: bytes) -> bytes:
    crc = zlib.crc32(kind + body)
    return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", crc)


def png_of(
    width: int,
    height: int,
    colour_type: int,
    depth: int,
    scanlines: bytes,
    *extra: bytes,
) -> bytes:
    """A PNG with the scanlines as given, filter bytes included, and the extra
    chunks (PLTE, tRNS) ahead of the image data."""
    header = struct.pack(">IIBBBBB", width, height, depth, colour_type, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", header)
        + b"".join(extra)
        + chunk(b"IDAT", zlib.compress(scanlines))
        + chunk(b"IEND", b"")
    )


def png(width: int, height: int) -> bytes:
    """A valid 8-bit RGBA PNG of one colour."""
    row = b"\x00" + bytes((42, 120, 214, 255)) * width
    header = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", header)
        + chunk(b"IDAT", zlib.compress(row * height))
        + chunk(b"IEND", b"")
    )


def make_project(
    root: Path, files: Mapping[str, bytes] | None = None, stack: str = STACK
) -> Path:
    """A project in root with files in its brand/ folder."""
    root.mkdir(parents=True, exist_ok=True)
    (root / "stack.yml").write_text(stack)
    for name, data in (files or {}).items():
        (root / "brand" / name).parent.mkdir(parents=True, exist_ok=True)
        (root / "brand" / name).write_bytes(data)
    return root


def run(*arguments: str) -> tuple[int, str]:
    """mb with arguments in the working directory: the exit code and stdout."""
    result = CliRunner().invoke(app, list(arguments))
    return result.exit_code, result.stdout


@contextmanager
def within(seconds: int) -> Iterator[None]:
    """Fails the test with TimeoutError when the block runs longer than seconds, so
    a check that was never made fails a test instead of hanging the run."""

    def expired(*_: object) -> None:
        raise TimeoutError(f"still running after {seconds} s")

    previous = signal.signal(signal.SIGALRM, expired)
    signal.alarm(seconds)
    try:
        yield
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, previous)
