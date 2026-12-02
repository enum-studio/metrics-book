"""What keeps a hostile PNG from crashing or exhausting the check: a truncated
chunk, a stream that inflates to gigabytes, a palette that is not there."""

import struct
import zlib
from collections.abc import Callable

import pytest
from brand_support import chunk, png, png_of

from metrics_book.brand.png import MAX_DECODED, PngError, read

SIGNATURE = b"\x89PNG\r\n\x1a\n"


def header(width: int, height: int, depth: int = 8, colour_type: int = 6) -> bytes:
    body = struct.pack(">IIBBBBB", width, height, depth, colour_type, 0, 0, 0)
    return SIGNATURE + chunk(b"IHDR", body)


def test_read_refuses_what_it_cannot_prove_is_a_png() -> None:
    good = png(4, 4)
    damaged = good[:20] + bytes([good[20] ^ 1]) + good[21:]
    interlaced = chunk(b"IHDR", struct.pack(">IIBBBBB", 4, 4, 8, 6, 0, 0, 1))

    assert read(good).width == 4
    for data in (
        damaged,
        good[:-12],
        SIGNATURE + interlaced + chunk(b"IEND", b""),
        b"GIF89a",
    ):
        with pytest.raises(PngError):
            read(data)


def test_read_refuses_sides_beyond_4096() -> None:
    data = header(5000, 5) + chunk(b"IEND", b"")

    with pytest.raises(PngError, match="each side is 1 to 4096"):
        read(data)


def test_a_chunk_that_claims_more_bytes_than_the_file_holds_is_a_png_error() -> None:
    # The length field says 1000; ten bytes follow. It used to be a struct.error.
    data = header(10, 10) + struct.pack(">I", 1000) + b"IDAT" + b"x" * 10

    with pytest.raises(PngError, match="ends inside a chunk"):
        read(data)


def test_a_chunk_that_runs_a_few_bytes_past_the_end_is_a_png_error() -> None:
    tail = struct.pack(">I", 5) + b"IDAT" + b"xxxx" + bytes(4)
    data = header(10, 10) + tail

    with pytest.raises(PngError):
        read(data)


@pytest.fixture
def inflated(monkeypatch: pytest.MonkeyPatch) -> list[int]:
    """The size of every result zlib gives while a test runs."""
    sizes: list[int] = []
    real_object, real_function = zlib.decompressobj, zlib.decompress

    class Spy:
        def __init__(self) -> None:
            self.inner = real_object()

        def decompress(self, data: bytes, max_length: int = 0) -> bytes:
            out = self.inner.decompress(data, max_length)
            sizes.append(len(out))
            return out

        def __getattr__(self, name: str) -> object:
            return getattr(self.inner, name)

    def whole(data: bytes, *arguments: int) -> bytes:
        out = real_function(data, *arguments)
        sizes.append(len(out))
        return out

    monkeypatch.setattr(zlib, "decompressobj", Spy)
    monkeypatch.setattr(zlib, "decompress", whole)
    return sizes


def test_a_stream_is_never_inflated_past_the_size_of_the_image(
    inflated: list[int],
) -> None:
    # A 64 x 64 RGBA image holds 64 * (64 * 4 + 1) bytes; the stream holds 10 MB.
    expected = 64 * (64 * 4 + 1)
    bomb = png_of(64, 64, 6, 8, bytes(10_000_000))

    with pytest.raises(PngError):
        read(bomb)

    assert inflated
    assert max(inflated) <= expected + 1


def test_an_image_that_would_decode_beyond_the_cap_is_refused_before_inflating(
    inflated: list[int],
) -> None:
    side = 4096
    data = header(side, side) + chunk(b"IDAT", zlib.compress(bytes(1000)))
    data += chunk(b"IEND", b"")

    with pytest.raises(PngError, match="decodes to"):
        read(data)

    assert inflated == []
    assert side * side * 4 > MAX_DECODED


def test_a_palette_image_with_no_palette_is_a_png_error() -> None:
    with pytest.raises(PngError, match="PLTE"):
        read(png_of(1, 1, 3, 8, b"\x00\x05"))


def test_a_palette_index_past_the_palette_is_a_png_error() -> None:
    palette = chunk(b"PLTE", bytes((1, 2, 3, 4, 5, 6)))

    with pytest.raises(PngError, match="palette"):
        read(png_of(1, 1, 3, 8, b"\x00\x05", palette)).rgba()


def rgba_of(data: bytes) -> bytes:
    return read(data).rgba()


@pytest.mark.parametrize(
    ("make", "expected"),
    [
        (
            lambda: png_of(2, 1, 6, 8, b"\x00" + bytes((1, 2, 3, 255, 4, 5, 6, 128))),
            bytes((1, 2, 3, 255, 4, 5, 6, 128)),
        ),
        (
            lambda: png_of(2, 1, 2, 8, b"\x00" + bytes((10, 20, 30, 40, 50, 60))),
            bytes((10, 20, 30, 255, 40, 50, 60, 255)),
        ),
        (
            lambda: png_of(1, 1, 0, 8, b"\x00\x7f"),
            bytes((127, 127, 127, 255)),
        ),
        (
            lambda: png_of(1, 1, 4, 8, b"\x00" + bytes((9, 200))),
            bytes((9, 9, 9, 200)),
        ),
        (
            lambda: png_of(1, 1, 6, 16, b"\x00" + bytes((1, 9, 2, 9, 3, 9, 4, 9))),
            bytes((1, 2, 3, 4)),
        ),
        (
            lambda: png_of(
                2,
                1,
                3,
                8,
                b"\x00\x01\x00",
                chunk(b"PLTE", bytes((1, 2, 3, 7, 8, 9))),
                chunk(b"tRNS", bytes((255, 64))),
            ),
            bytes((7, 8, 9, 64, 1, 2, 3, 255)),
        ),
    ],
)
def test_rgba_gives_eight_bit_rgba_for_every_colour_type(
    make: Callable[[], bytes], expected: bytes
) -> None:
    assert rgba_of(make()) == expected


def test_rgba_undoes_the_sub_up_and_paeth_filters() -> None:
    sub = png_of(2, 1, 6, 8, b"\x01" + bytes((10, 0, 0, 255, 10, 0, 0, 0)))
    rows = b"\x00" + bytes((1, 2, 3, 4)) + b"\x02" + bytes((1, 1, 1, 1))
    up = png_of(1, 2, 6, 8, rows)
    paeth = png_of(2, 1, 6, 8, b"\x04" + bytes((10, 0, 0, 255, 10, 0, 0, 0)))

    assert rgba_of(sub) == bytes((10, 0, 0, 255, 20, 0, 0, 255))
    assert rgba_of(up) == bytes((1, 2, 3, 4, 2, 3, 4, 5))
    assert rgba_of(paeth) == bytes((10, 0, 0, 255, 20, 0, 0, 255))


def test_rgba_refuses_a_filter_png_does_not_define() -> None:
    with pytest.raises(PngError, match="filter 9"):
        rgba_of(png_of(1, 1, 6, 8, b"\x09" + bytes(4)))


def test_a_chunk_with_a_wrong_crc_is_refused_even_when_it_is_not_image_data() -> None:
    good = png(4, 4)
    ancillary = chunk(b"tEXt", b"Comment\x00hello")
    damaged = ancillary[:-1] + bytes([ancillary[-1] ^ 0xFF])
    at = len(SIGNATURE) + 25  # after the 13 byte IHDR chunk

    assert read(good[:at] + ancillary + good[at:]).width == 4
    with pytest.raises(PngError, match="tEXt chunk is damaged"):
        read(good[:at] + damaged + good[at:])


def test_a_flipped_bit_in_the_image_data_is_caught_by_its_crc() -> None:
    good = png(4, 4)
    start = good.index(b"IDAT") + 4
    damaged = good[:start] + bytes([good[start] ^ 1]) + good[start + 1 :]

    with pytest.raises(PngError, match="IDAT chunk is damaged"):
        read(damaged)
