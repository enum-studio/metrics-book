"""The sign-in panel's photo and video (`components.sign_in.image` and `.video`):
a project file directly under `brand/`, known by its first bytes and read only
as far as its header says, so no image or video library parses it.

The photo is JPEG, PNG or WebP, at most 1 MiB and 4096 px a side, and at least
1200 by 800 px so it stays sharp in the panel at 1440 by 900. The video is an
MP4 of H.264 video with no sound, at most 4 MiB and 30 seconds; the photo is
its poster, so a video comes with a photo. mb build bakes them as
`sign-in.<jpg|png|webp>` and `sign-in.mp4`, whatever the project named them.

Both are served to anyone, as committed: mb strips nothing. A file whose
metadata gives a place, as a phone's photo or video does, is refused
(`brand.media_metadata`); other metadata, such as an encoder's name, is not."""

import errno
import os
import re
import stat
import struct
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

from metrics_book.brand import BRAND_FOLDER, ROLES, SOCIAL, BrandError, Settings
from metrics_book.brand.rules import verdict
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal
from metrics_book.output.result import Check

PHOTO_MAX_BYTES = 1024 * 1024
PHOTO_MAX_SIDE = 4096
PHOTO_MIN = (1200, 800)
VIDEO_MAX_BYTES = 4 * 1024 * 1024
VIDEO_MAX_SECONDS = 30
# A file directly under brand/, named in lower case: nothing a path or a
# stylesheet could read as anything else.
NAME = re.compile(r"[a-z0-9]+(?:[-_][a-z0-9]+)*")
PHOTO_EXTENSIONS = {".jpg": "jpeg", ".jpeg": "jpeg", ".png": "png", ".webp": "webp"}
VIDEO_EXTENSIONS = {".mp4": "mp4"}
# The name mb build serves each kind under (apps/api/src/brand/paths.ts).
SERVED = {
    "jpeg": "sign-in.jpg",
    "png": "sign-in.png",
    "webp": "sign-in.webp",
    "mp4": "sign-in.mp4",
}
SIGNATURES = (
    (b"\xff\xd8\xff", "jpeg"),
    (b"\x89PNG\r\n\x1a\n", "png"),
)
# The MP4 brands of ISO base media files a browser plays as video/mp4.
MP4_BRANDS = frozenset(
    {b"isom", b"iso2", b"iso4", b"iso5", b"iso6", b"mp41", b"mp42", b"avc1", b"M4V "}
)
H264 = frozenset({b"avc1", b"avc3"})
# Where a place is written. A photo: EXIF's GPS latitude (2) and longitude (4),
# under the GPS IFD (0x8825), and XMP's GPS keys. A video: QuickTime's
# ©xyz (ISO 6709), 3GPP's loci, Apple's location keys and the same XMP keys.
EXIF_GPS_IFD = 0x8825
EXIF_GPS_PLACE = frozenset({2, 4})
XMP_PLACE = (b"GPSLatitude", b"GPSLongitude")
MP4_PLACE_BOXES = frozenset({b"\xa9xyz", b"loci"})
MP4_PLACE_KEY = b"com.apple.quicktime.location"
MP4_METADATA = frozenset({b"moov", b"trak", b"udta", b"meta", b"ilst"})
# Boxes nest this deep at most (moov, trak, udta, meta, ilst, an item); a file
# nested deeper is refused instead of walked.
MP4_MAX_DEPTH = 8
# A track handler that carries no place: video, and a timecode.
MP4_PLAIN_HANDLERS = frozenset({b"vide", b"soun", b"tmcd"})
# The focal point: a keyword or two whole percentages, which look.css writes as
# the photo's object-position.
POSITIONS = {
    "center": "50% 50%",
    "top": "50% 0%",
    "bottom": "50% 100%",
    "left": "0% 50%",
    "right": "100% 50%",
}
PERCENTS = re.compile(r"([0-9]{1,3})% ([0-9]{1,3})%")
SIGN_IN = "brand.components.sign_in"
# The brand files a photo may not stand in for.
RESERVED = frozenset({*ROLES, PurePosixPath(SOCIAL).stem})


def position_of(value: object) -> str | None:
    """The CSS object-position a focal point stands for, or None if it is not one."""
    if not isinstance(value, str):
        return None
    if value in POSITIONS:
        return POSITIONS[value]
    found = PERCENTS.fullmatch(value)
    if found and all(int(part) <= 100 for part in found.groups()):
        return f"{int(found[1])}% {int(found[2])}%"
    return None


def kind_of(data: bytes) -> str | None:
    """What a file is by its first bytes: jpeg, png, webp or mp4, else None."""
    for start, kind in SIGNATURES:
        if data.startswith(start):
            return kind
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    if data[4:8] == b"ftyp":
        return "mp4"
    return None


def name_of(setting: object, video: bool) -> str | None:
    """The file name under brand/ a setting names, or None for a path that is not
    a plain file directly under brand/ with an allowed extension."""
    if not isinstance(setting, str):
        return None
    path = PurePosixPath(setting)
    allowed = VIDEO_EXTENSIONS if video else PHOTO_EXTENSIONS
    if (
        setting != str(path)
        or len(path.parts) != 2
        or path.parts[0] != BRAND_FOLDER
        or path.suffix not in allowed
        or NAME.fullmatch(path.stem) is None
        or path.stem in RESERVED
        or len(path.name) > 64
    ):
        return None
    return path.name


def media_names(settings: Settings) -> dict[str, str]:
    """The brand/ file each media key names, by key, for the keys that name one."""
    components = settings.get("components")
    sign_in = components.get("sign_in") if isinstance(components, dict) else None
    if not isinstance(sign_in, dict):
        return {}
    return {
        key: name
        for key in ("image", "video")
        if (name := name_of(sign_in.get(key), key == "video")) is not None
    }


def limit_of(name: str) -> int:
    return VIDEO_MAX_BYTES if PurePosixPath(name).suffix == ".mp4" else PHOTO_MAX_BYTES


def read_media(root: Path, settings: Settings) -> dict[str, bytes]:
    """The photo and the video the settings name, by name under brand/: each read
    without following a link, and only to one byte past its limit, so a file too
    large is known as one without being read whole. A missing file is left out
    (check_sign_in_media names it); a link or a folder is refused."""
    found: dict[str, bytes] = {}
    for name in media_names(settings).values():
        path = root / BRAND_FOLDER / name
        field = f"{BRAND_FOLDER}/{name}"
        try:
            descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            continue
        except OSError as error:
            # O_NOFOLLOW answers ELOOP for a link (EMLINK on FreeBSD);
            # anything else, a permission error say, is a file that cannot be read.
            if error.errno in (errno.ELOOP, errno.EMLINK):
                refusal = Refusal(
                    codes.SYMLINK,
                    field,
                    f"{path} is a symbolic link",
                    "a plain file, not a link",
                    "replace the link with the file itself",
                )
            else:
                refusal = Refusal(
                    codes.SOURCE_UNREADABLE,
                    field,
                    f"{path}: {error.strerror or type(error).__name__}",
                    "a file this user can read",
                    "fix the file's permissions, or name another file",
                )
            raise BrandError([refusal]) from error
        try:
            if not stat.S_ISREG(os.fstat(descriptor).st_mode):
                raise BrandError(
                    [
                        Refusal(
                            codes.SOURCE_NOT_REGULAR,
                            field,
                            str(path),
                            "a regular file, not a folder, pipe or device",
                            "name an image or video file",
                        )
                    ]
                )
            found[name] = read_capped(descriptor, limit_of(name))
        finally:
            os.close(descriptor)
    return found


def read_capped(descriptor: int, limit: int) -> bytes:
    """At most limit + 1 bytes of an open file."""
    data = b""
    while len(data) <= limit and (chunk := os.read(descriptor, limit + 1 - len(data))):
        data += chunk
    return data


def check_sign_in_media(settings: Settings, files: Mapping[str, bytes]) -> list[Check]:
    """The photo and video rules for the sign-in panel. files hold the named files
    by their name under brand/, as read_media reads them."""
    components = settings.get("components")
    sign_in = components.get("sign_in") if isinstance(components, dict) else None
    if not isinstance(sign_in, dict):
        return []
    checks: list[Check] = []
    if "position" in sign_in:
        value = sign_in["position"]
        checks.append(
            verdict(
                codes.BRAND_COMPONENT,
                f"{SIGN_IN}.position",
                str(value),
                f"one of {', '.join(POSITIONS)}, or two whole percentages "
                'from 0 to 100, across then down, such as "30% 60%"',
                position_of(value) is not None,
                "center",
            )
        )
    if "pause_button" in sign_in:
        value = sign_in["pause_button"]
        checks.append(
            verdict(
                codes.BRAND_COMPONENT,
                f"{SIGN_IN}.pause_button",
                str(value),
                "true or false: whether the video has a pause button",
                isinstance(value, bool),
                "true",
            )
        )
    if "inset" in sign_in:
        value = sign_in["inset"]
        checks.append(
            verdict(
                codes.BRAND_COMPONENT,
                f"{SIGN_IN}.inset",
                str(value),
                "normal or none: none draws the panel edge to edge",
                value in ("normal", "none"),
                "normal",
            )
        )
    if "image" in sign_in:
        checks += _photo(sign_in["image"], files)
    if "video" in sign_in:
        checks.append(
            verdict(
                codes.BRAND_SIGN_IN_VIDEO_WITHOUT_IMAGE,
                f"{SIGN_IN}.video",
                str(sign_in["video"]),
                "a video comes with an image, its poster and what shows when "
                "the video does not play",
                "image" in sign_in,
                "add image: brand/sign-in.jpg, a still from the video",
            )
        )
        checks += _video(sign_in["video"], files)
    return checks


def _missing(code: str, field: str, setting: object, video: bool) -> Check | None:
    """A refusal for a setting that names no file directly under brand/, or None."""
    name = name_of(setting, video)
    extensions = ", ".join(VIDEO_EXTENSIONS if video else PHOTO_EXTENSIONS)
    if name is not None:
        return None
    shown = PurePosixPath(str(setting)).name
    stem = NAME.fullmatch(PurePosixPath(shown).stem)
    return verdict(
        code,
        field,
        str(setting),
        f"a file directly under {BRAND_FOLDER}/, named in lower-case letters, "
        f"digits, hyphens and underscores, ending in {extensions}",
        False,
        f"{BRAND_FOLDER}/{PurePosixPath(shown).stem if stem else 'sign-in'}"
        f"{'.mp4' if video else '.jpg'}",
    )


def _photo(setting: object, files: Mapping[str, bytes]) -> list[Check]:
    field = f"{SIGN_IN}.image"
    if refused := _missing(codes.BRAND_SIGN_IN_IMAGE_MISSING, field, setting, False):
        return [refused]
    name = str(name_of(setting, False))
    data = files.get(name)
    if data is None:
        return [
            verdict(
                codes.BRAND_SIGN_IN_IMAGE_MISSING,
                field,
                str(setting),
                "a file the project has",
                False,
                f"add {BRAND_FOLDER}/{name}, or name the file that is there",
            )
        ]
    kind = kind_of(data)
    expected = PHOTO_EXTENSIONS[PurePosixPath(name).suffix]
    typed = verdict(
        codes.BRAND_SIGN_IN_IMAGE_TYPE,
        field,
        f"{kind} by its first bytes" if kind else "no image signature",
        "a JPEG, PNG or WebP file whose extension agrees with its first bytes",
        kind == expected,
        f"rename it to end in .{SERVED[kind].rsplit('.', 1)[1]}"
        if kind is not None and kind in PHOTO_EXTENSIONS.values()
        else "export the photo as JPEG",
    )
    if not typed.passed:
        return [typed]
    placed = photo_place(data, expected)
    metadata = verdict(
        codes.BRAND_MEDIA_METADATA,
        field,
        placed or "no place in its metadata",
        "no location in its metadata: mb strips nothing, and the photo is served "
        "to anyone as it is",
        placed is None,
        f"remove its metadata, such as exiftool -all= {BRAND_FOLDER}/{name}",
    )
    large = verdict(
        codes.BRAND_SIGN_IN_IMAGE_TOO_LARGE,
        field,
        f"{len(data)} bytes",
        f"at most {PHOTO_MAX_BYTES} bytes",
        len(data) <= PHOTO_MAX_BYTES,
        "export it as a JPEG at quality 80, about 1600 px wide",
    )
    if not large.passed:
        return [typed, metadata, large]
    size = photo_size(data, expected)
    if size is None:
        return [
            typed,
            metadata,
            large,
            verdict(
                codes.BRAND_SIGN_IN_IMAGE_TYPE,
                field,
                "no size in its header",
                f"a {expected.upper()} whose header gives its width and height",
                False,
                "export the photo again",
            ),
        ]
    width, height = size
    most, (least_w, least_h) = PHOTO_MAX_SIDE, PHOTO_MIN
    return [
        typed,
        metadata,
        large,
        verdict(
            codes.BRAND_SIGN_IN_IMAGE_TOO_LARGE,
            field,
            f"{width} x {height} px",
            f"at most {most} px a side",
            width <= most and height <= most,
            f"resize it to at most {most} px a side, such as 1600 px wide",
        ),
        verdict(
            codes.BRAND_SIGN_IN_IMAGE_TOO_SMALL,
            field,
            f"{width} x {height} px",
            f"at least {least_w} x {least_h} px, so it stays sharp beside the "
            "sign-in form at 1440 x 900",
            width >= least_w and height >= least_h,
            f"export it at {least_w} x {least_h} px or more",
        ),
    ]


def _video(setting: object, files: Mapping[str, bytes]) -> list[Check]:
    field = f"{SIGN_IN}.video"
    if refused := _missing(codes.BRAND_SIGN_IN_VIDEO_MISSING, field, setting, True):
        return [refused]
    name = str(name_of(setting, True))
    data = files.get(name)
    if data is None:
        return [
            verdict(
                codes.BRAND_SIGN_IN_VIDEO_MISSING,
                field,
                str(setting),
                "a file the project has",
                False,
                f"add {BRAND_FOLDER}/{name}, or name the file that is there",
            )
        ]
    large = verdict(
        codes.BRAND_SIGN_IN_VIDEO_TOO_LARGE,
        field,
        f"{len(data)} bytes",
        f"at most {VIDEO_MAX_BYTES} bytes",
        len(data) <= VIDEO_MAX_BYTES,
        "export it at 1280 px wide, H.264 at about 2 Mbit/s, with no sound",
    )
    if not large.passed:
        return [large]
    facts = video_facts(data)
    typed = verdict(
        codes.BRAND_SIGN_IN_VIDEO_TYPE,
        field,
        facts.problem or "an MP4 of H.264 video",
        "an MP4 file (its ftyp box) with an H.264 video track",
        facts.problem is None,
        "export it as MP4 with H.264 video",
    )
    if not typed.passed:
        return [large, typed]
    placed = video_place(data) or facts.extra
    return [
        large,
        typed,
        verdict(
            codes.BRAND_MEDIA_METADATA,
            field,
            placed or "no place in its metadata",
            "no location in its metadata: mb strips nothing, and the video is "
            "served to anyone as it is",
            placed is None,
            f"remove its metadata, such as ffmpeg -i {BRAND_FOLDER}/{name} "
            "-map_metadata -1 -an -c:v copy out.mp4, then use out.mp4",
        ),
        verdict(
            codes.BRAND_SIGN_IN_VIDEO_AUDIO,
            field,
            "a sound track" if facts.audio else "no sound track",
            "no sound track: mb strips nothing, so the file is served as it is",
            not facts.audio,
            "export it again without sound, such as ffmpeg -i in.mp4 -an "
            "-c:v copy out.mp4",
        ),
        verdict(
            codes.BRAND_SIGN_IN_VIDEO_TOO_LONG,
            field,
            f"{facts.seconds:.1f} s",
            f"at most {VIDEO_MAX_SECONDS} s",
            facts.seconds <= VIDEO_MAX_SECONDS,
            f"cut it to a loop of at most {VIDEO_MAX_SECONDS} s; 6 to 10 s is plenty",
        ),
    ]


def photo_size(data: bytes, kind: str) -> tuple[int, int] | None:
    """A photo's width and height from its header, or None when it has none."""
    try:
        if kind == "png":
            if data[12:16] != b"IHDR":
                return None
            width, height = struct.unpack(">II", data[16:24])
            return width, height
        if kind == "webp":
            return _webp_size(data)
        if kind == "jpeg":
            return _jpeg_size(data)
    except (struct.error, IndexError):
        return None
    return None


def _webp_size(data: bytes) -> tuple[int, int] | None:
    chunk = data[12:16]
    if chunk == b"VP8X":
        width = int.from_bytes(data[24:27], "little") + 1
        height = int.from_bytes(data[27:30], "little") + 1
        return width, height
    if chunk == b"VP8L" and data[20:21] == b"\x2f":
        bits = int.from_bytes(data[21:25], "little")
        return (bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1
    if chunk == b"VP8 " and data[23:26] == b"\x9d\x01\x2a":
        width, height = struct.unpack("<HH", data[26:30])
        return width & 0x3FFF, height & 0x3FFF
    return None


# The JPEG start-of-frame markers, which carry the size: every SOFn but DHT
# (C4), JPG (C8) and DAC (CC).
SOF = frozenset(range(0xC0, 0xD0)) - {0xC4, 0xC8, 0xCC}


def _jpeg_size(data: bytes) -> tuple[int, int] | None:
    at = 2
    while at + 4 <= len(data):
        if data[at] != 0xFF:
            return None
        marker = data[at + 1]
        if marker == 0xFF:
            at += 1
            continue
        if marker in (0x01, *range(0xD0, 0xD9)):
            at += 2
            continue
        if marker in (0xD9, 0xDA):
            return None
        (length,) = struct.unpack(">H", data[at + 2 : at + 4])
        if marker in SOF:
            height, width = struct.unpack(">HH", data[at + 5 : at + 9])
            return width, height
        at += 2 + length
    return None


@dataclass(frozen=True)
class VideoFacts:
    """What an MP4's boxes say: why it is not a playable H.264 MP4 (None when it
    is), whether it has a sound track, and its length."""

    problem: str | None
    audio: bool = False
    seconds: float = 0.0
    extra: str | None = None


def _boxes(data: bytes, start: int, end: int) -> list[tuple[bytes, int, int]]:
    """The boxes between start and end: each type with where its body starts and
    ends. Raises ValueError for a box that runs past its parent."""
    found: list[tuple[bytes, int, int]] = []
    at = start
    while at + 8 <= end:
        size, kind = struct.unpack(">I4s", data[at : at + 8])
        body = at + 8
        if size == 1:
            if at + 16 > end:
                raise ValueError("a box is cut short")
            (size,) = struct.unpack(">Q", data[at + 8 : at + 16])
            body = at + 16
        elif size == 0:
            size = end - at
        if size < body - at or at + size > end:
            raise ValueError("a box runs past its parent")
        found.append((kind, body, at + size))
        at += size
    return found


def _child(
    data: bytes, parent: tuple[bytes, int, int], kind: bytes
) -> tuple[bytes, int, int] | None:
    return next((b for b in _boxes(data, parent[1], parent[2]) if b[0] == kind), None)


def video_facts(data: bytes) -> VideoFacts:
    """Reads an MP4's ftyp, its movie header and each track's handler and sample
    description; no frame is decoded."""
    try:
        top = _boxes(data, 0, len(data))
    except (ValueError, struct.error):
        return VideoFacts("boxes that do not fit the file")
    if not top or top[0][0] != b"ftyp":
        return VideoFacts("no ftyp box first, so not an MP4")
    ftyp = top[0]
    brands = {
        data[at : at + 4]
        for at in (ftyp[1], *range(ftyp[1] + 8, ftyp[2] - 3, 4))
        if at + 4 <= ftyp[2]
    }
    if not brands & MP4_BRANDS:
        names = ", ".join(sorted(b.decode("latin-1").strip() for b in brands))
        return VideoFacts(f"ftyp brands {names}, not MP4")
    kinds = [box[0] for box in top]
    if b"moof" in kinds:
        return VideoFacts("a fragmented MP4")
    moov = next((box for box in top if box[0] == b"moov"), None)
    if moov is None:
        return VideoFacts("no moov box")
    try:
        mvhd = _child(data, moov, b"mvhd")
        if mvhd is None:
            return VideoFacts("no movie header")
        version = data[mvhd[1]]
        if version == 1:
            timescale, duration = struct.unpack(
                ">IQ", data[mvhd[1] + 20 : mvhd[1] + 32]
            )
        else:
            timescale, duration = struct.unpack(
                ">II", data[mvhd[1] + 12 : mvhd[1] + 20]
            )
        if timescale == 0 or duration in (0, 0xFFFFFFFF, 0xFFFFFFFFFFFFFFFF):
            return VideoFacts("no length in its movie header")
        audio, codecs = False, set[bytes]()
        extra: set[bytes] = set()
        for trak in (b for b in _boxes(data, moov[1], moov[2]) if b[0] == b"trak"):
            mdia = _child(data, trak, b"mdia")
            hdlr = _child(data, mdia, b"hdlr") if mdia else None
            handler = data[hdlr[1] + 8 : hdlr[1] + 12] if hdlr else b""
            if handler == b"soun":
                audio = True
            if handler not in MP4_PLAIN_HANDLERS:
                extra.add(handler)
            if handler != b"vide" or mdia is None:
                continue
            minf = _child(data, mdia, b"minf")
            stbl = _child(data, minf, b"stbl") if minf else None
            stsd = _child(data, stbl, b"stsd") if stbl else None
            if stsd is not None:
                codecs.add(data[stsd[1] + 12 : stsd[1] + 16])
    except (ValueError, struct.error, IndexError):
        return VideoFacts("boxes that do not fit the file")
    if not codecs:
        return VideoFacts("no video track")
    if not codecs <= H264:
        names = ", ".join(sorted(c.decode("latin-1") for c in codecs))
        return VideoFacts(f"video in {names}, not H.264")
    other = (
        "a track that is not video or sound: "
        + ", ".join(sorted(h.decode("latin-1").strip() or "unnamed" for h in extra))
        if extra
        else None
    )
    return VideoFacts(None, audio, duration / timescale, other)


def photo_place(data: bytes, kind: str) -> str | None:
    """Where a photo's metadata gives a place, or None: EXIF GPS (a JPEG's APP1,
    a PNG's eXIf, a WebP's EXIF) or XMP GPS keys (a JPEG's APP1, a WebP's XMP,
    a PNG's uncompressed text). Read from the header only."""
    try:
        for name, body in _photo_metadata(data, kind):
            if name == "exif" and _exif_place(body):
                return "a GPS position in its EXIF"
            if any(key in body for key in XMP_PLACE):
                return "a GPS position in its XMP"
    except (struct.error, IndexError, ValueError):
        # A block that cannot be read cannot be shown to hold no place.
        return "metadata that does not parse"
    return None


def _photo_metadata(data: bytes, kind: str) -> list[tuple[str, bytes]]:
    """Each metadata block of a photo, as ("exif", TIFF bytes) or ("text", bytes)."""
    found: list[tuple[str, bytes]] = []
    if kind == "jpeg":
        at = 2
        while at + 4 <= len(data):
            if data[at] != 0xFF:
                break
            marker = data[at + 1]
            if marker == 0xFF:
                at += 1
                continue
            if marker in (0x01, *range(0xD0, 0xD8)):
                at += 2
                continue
            if marker in (0xD9, 0xDA):
                break
            (length,) = struct.unpack(">H", data[at + 2 : at + 4])
            body = data[at + 4 : at + 2 + length]
            if marker == 0xE1:
                exif = body.startswith(b"Exif\x00\x00")
                if body.startswith(b"Exif") and not exif:
                    raise ValueError("an Exif header that is not Exif and two NULs")
                found.append(("exif", body[6:]) if exif else ("text", body))
            at += 2 + length
    elif kind == "png":
        at = 8
        while at + 8 <= len(data):
            length, chunk = struct.unpack(">I4s", data[at : at + 8])
            body = data[at + 8 : at + 8 + length]
            if chunk == b"eXIf":
                found.append(("exif", body))
            elif chunk in (b"iTXt", b"tEXt"):
                found.append(("text", body))
            elif chunk == b"IEND":
                break
            at += 12 + length
    elif kind == "webp":
        at = 12
        while at + 8 <= len(data):
            chunk, length = struct.unpack("<4sI", data[at : at + 8])
            body = data[at + 8 : at + 8 + length]
            if chunk == b"EXIF":
                exif = body.startswith(b"Exif\x00\x00")
                found.append(("exif", body[6:] if exif else body))
            elif chunk == b"XMP ":
                found.append(("text", body))
            at += 8 + length + (length & 1)
    return found


def _exif_place(tiff: bytes) -> bool:
    """Whether EXIF's GPS IFD gives a latitude or a longitude. A GPS IFD that
    cannot be read counts as a place, and so does a block that is not EXIF
    (ValueError, which photo_place turns into a refusal)."""
    order = {b"II": "<", b"MM": ">"}.get(tiff[:2])
    if order is None:
        raise ValueError("an unknown byte order")
    (first,) = struct.unpack(order + "I", tiff[4:8])
    entries = _ifd(tiff, first, order)
    if entries is None:
        raise ValueError("an IFD that does not fit the block")
    if EXIF_GPS_IFD not in entries:
        return False
    (pointer,) = struct.unpack(order + "I", entries[EXIF_GPS_IFD])
    gps = _ifd(tiff, pointer, order)
    return gps is None or bool(EXIF_GPS_PLACE & gps.keys())


def _ifd(tiff: bytes, at: int, order: str) -> dict[int, bytes] | None:
    """An IFD's tags with each entry's four value bytes, or None when it does
    not fit the block."""
    if at + 2 > len(tiff):
        return None
    (count,) = struct.unpack(order + "H", tiff[at : at + 2])
    if at + 2 + 12 * count > len(tiff):
        return None
    entries: dict[int, bytes] = {}
    for start in range(at + 2, at + 2 + 12 * count, 12):
        (tag,) = struct.unpack(order + "H", tiff[start : start + 2])
        entries[tag] = tiff[start + 8 : start + 12]
    return entries


def video_place(data: bytes) -> str | None:
    """Where an MP4's metadata gives a place, or None: a ©xyz or loci box, an
    Apple location key or XMP GPS keys, in the movie's or a track's udta and
    meta, or a top-level meta or uuid box. The media data is not read."""
    try:
        top = _boxes(data, 0, len(data))
    except (ValueError, struct.error):
        return "metadata that does not parse"
    return _place_in(data, [b for b in top if b[0] != b"mdat"], 0)


def _has(data: bytes, markers: tuple[bytes, ...], start: int, end: int) -> bool:
    """Whether a marker is in data[start:end], searched without copying."""
    return any(data.find(m, start, end) != -1 for m in markers)


def _place_in(
    data: bytes, boxes: list[tuple[bytes, int, int]], depth: int
) -> str | None:
    if depth > MP4_MAX_DEPTH:
        return "metadata nested too deeply to read"
    for kind, start, end in boxes:
        if kind in MP4_PLACE_BOXES:
            return f"a {kind.decode('latin-1')} location box"
        if kind in (b"keys", b"XMP_", b"uuid", b"meta") and _has(
            data, (MP4_PLACE_KEY,), start, end
        ):
            return "an Apple location key"
        if kind in (b"XMP_", b"uuid") and _has(data, XMP_PLACE, start, end):
            return "a GPS position in its XMP"
        if kind not in MP4_METADATA:
            continue
        # An ISO meta box is a full box: four bytes of version and flags come
        # before its children. QuickTime's starts with them.
        first = start + (
            4 if kind == b"meta" and data[start + 4 : start + 8] != b"hdlr" else 0
        )
        try:
            children = _boxes(data, first, end)
        except (ValueError, struct.error):
            # Boxes that do not fit could hide a place: refused, not skipped.
            return "metadata that does not parse"
        if found := _place_in(data, children, depth + 1):
            return found
    return None
