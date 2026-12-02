"""A PNG a project supplies is decoded here, to prove it is one and to measure it.

The decoder is small on purpose: it reads 8 and 16 bit images that are not
interlaced, which is what every export tool writes by default. The sizes are
bounded before anything is inflated, so a small file cannot expand into memory.
"""

import struct
import zlib
from dataclasses import dataclass

SIGNATURE = b"\x89PNG\r\n\x1a\n"
MAX_BYTES = 1_000_000
MAX_SIDE = 4096
# What a PNG may decode to, in bytes before filtering. 16 MiB is a 2048 px square
# in RGBA: far more than a logo needs, and unfiltering it takes seconds, not minutes.
MAX_DECODED = 16 * 1024 * 1024
# Colour type to samples per pixel.
SAMPLES = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}


class PngError(ValueError):
    """The bytes are not a PNG this reader accepts; the message says why."""


@dataclass(frozen=True)
class Png:
    width: int
    height: int
    colour_type: int = 6
    depth: int = 8
    palette: bytes = b""
    transparency: bytes = b""
    scanlines: bytes = b""

    def rgba(self) -> bytes:
        """The image as 8-bit RGBA, row by row: 4 bytes a pixel, `width * height * 4`
        in all. Built from whole-image slices, with no object for each pixel."""
        step = SAMPLES[self.colour_type] * self.depth // 8
        samples = self.depth // 8
        flat = _unfilter(self.scanlines, self.height, self.width * step, step)
        # Keep the high byte of a 16-bit sample, then split the interleaved samples.
        channels = [flat[n * samples :: step] for n in range(SAMPLES[self.colour_type])]
        count = self.width * self.height
        out = bytearray(b"\xff") * (4 * count)
        match self.colour_type:
            case 0 | 4:
                for target in range(3):
                    out[target::4] = channels[0]
                if self.colour_type == 4:
                    out[3::4] = channels[1]
            case 2 | 6:
                for target in range(3):
                    out[target::4] = channels[target]
                if self.colour_type == 6:
                    out[3::4] = channels[3]
            case _:
                self._expand_palette(out, channels[0])
        return bytes(out)

    def _expand_palette(self, out: bytearray, indices: bytes) -> None:
        colours = len(self.palette) // 3
        if indices and max(indices) >= colours:
            raise PngError(f"a pixel uses palette entry {max(indices)} of {colours}")
        for target in range(3):
            table = bytes(self.palette[target::3]).ljust(256, b"\0")
            out[target::4] = indices.translate(table)
        alpha = self.transparency.ljust(256, b"\xff")
        out[3::4] = indices.translate(alpha)


def read(data: bytes) -> Png:
    """Checks the structure of a PNG and inflates it; raises PngError."""
    if len(data) > MAX_BYTES:
        raise PngError(f"{len(data)} bytes; a PNG is at most {MAX_BYTES}")
    if not data.startswith(SIGNATURE):
        raise PngError("it does not start with the PNG signature")
    chunks = _chunks(data)
    if not chunks or chunks[0][0] != b"IHDR" or len(chunks[0][1]) != 13:
        raise PngError("the first chunk is not a 13 byte IHDR")
    width, height, depth, colour_type, _, _, interlace = struct.unpack(
        ">IIBBBBB", chunks[0][1]
    )
    if not (0 < width <= MAX_SIDE and 0 < height <= MAX_SIDE):
        raise PngError(f"{width} x {height}; each side is 1 to {MAX_SIDE} px")
    if colour_type not in SAMPLES or depth not in (8, 16):
        raise PngError(
            f"colour type {colour_type} at {depth} bits is not read; "
            "export as 8-bit RGBA"
        )
    if colour_type == 3 and depth != 8:
        raise PngError("a palette image must be 8-bit; export as 8-bit RGBA")
    if interlace:
        raise PngError("it is interlaced; export without interlacing")
    if chunks[-1][0] != b"IEND":
        raise PngError("it has no IEND chunk")
    stride = width * SAMPLES[colour_type] * depth // 8
    expected = height * (stride + 1)
    if expected > MAX_DECODED:
        raise PngError(
            f"it decodes to {expected} bytes; at most {MAX_DECODED}. Export it smaller"
        )
    parts = {kind: body for kind, body in chunks if kind in (b"PLTE", b"tRNS")}
    if colour_type == 3 and not parts.get(b"PLTE"):
        raise PngError("a palette image has no PLTE chunk; export as 8-bit RGBA")
    packed = b"".join(body for kind, body in chunks if kind == b"IDAT")
    inflater = zlib.decompressobj()
    try:
        inflated = inflater.decompress(packed, expected + 1)
    except zlib.error as error:
        raise PngError(f"its image data does not inflate: {error}") from error
    if len(inflated) != expected or inflater.unconsumed_tail:
        raise PngError(f"its image data is {len(inflated)} bytes, not {expected}")
    return Png(
        width,
        height,
        colour_type,
        depth,
        parts.get(b"PLTE", b""),
        parts.get(b"tRNS", b""),
        inflated,
    )


def _chunks(data: bytes) -> list[tuple[bytes, bytes]]:
    chunks: list[tuple[bytes, bytes]] = []
    at = len(SIGNATURE)
    while at < len(data):
        if at + 12 > len(data):
            raise PngError("it ends inside a chunk")
        (length,) = struct.unpack(">I", data[at : at + 4])
        end = at + 12 + length
        if end > len(data):
            raise PngError("it ends inside a chunk")
        kind, body = data[at + 4 : at + 8], data[at + 8 : at + 8 + length]
        (crc,) = struct.unpack(">I", data[end - 4 : end])
        if zlib.crc32(kind + body) != crc:
            raise PngError(f"the {kind.decode('latin-1')} chunk is damaged")
        chunks.append((kind, body))
        at = end
    return chunks


def _unfilter(scanlines: bytes, height: int, stride: int, step: int) -> bytes:
    """The scanlines with every row's filter undone, as one buffer of rows."""
    out = bytearray()
    above = bytes(stride)
    for y in range(height):
        start = y * (stride + 1)
        kind = scanlines[start]
        line = bytearray(scanlines[start + 1 : start + 1 + stride])
        if kind not in range(5):
            raise PngError(f"row {y} has filter {kind}, which PNG lacks")
        if kind == 2:
            line = bytearray((a + b) & 255 for a, b in zip(line, above, strict=True))
        elif kind:
            for x in range(stride):
                left = line[x - step] if x >= step else 0
                corner = above[x - step] if x >= step else 0
                if kind == 1:
                    predicted = left
                elif kind == 3:
                    predicted = (left + above[x]) // 2
                else:
                    predicted = _paeth(left, above[x], corner)
                line[x] = (line[x] + predicted) & 255
        out += line
        above = bytes(line)
    return bytes(out)


def _paeth(left: int, above: int, corner: int) -> int:
    guess = left + above - corner
    distances = (abs(guess - left), abs(guess - above), abs(guess - corner))
    return (left, above, corner)[distances.index(min(distances))]
