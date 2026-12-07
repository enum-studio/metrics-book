"""The sign-in panel's photo and video: `components.sign_in.image`, `.video` and
`.position`, held by mb check, set by mb brand apply and baked by mb build. Every
file here is synthetic: headers and boxes, never someone's photo."""

import json
import struct
from pathlib import Path
from typing import Any

import pytest
import yaml
from brand_support import STACK, chunk, make_project, png, run

from metrics_book.brand.check import OVERLAY_DARKEST, check_brand, over
from metrics_book.brand.edit import load
from metrics_book.brand.media import photo_size, video_facts
from metrics_book.checks.brand import is_brand_input
from metrics_book.dev.brand_image import stage_brand
from metrics_book.palettes.colour import contrast
from metrics_book.palettes.resolve import resolve


def jpeg(width: int, height: int, padding: int = 0) -> bytes:
    """A JPEG's header: SOI, a JFIF APP0, a comment of padding bytes and a SOF0
    with the size, then EOI. Enough for every rule, which reads no pixel."""
    jfif = b"JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00"
    app0 = b"\xff\xe0" + struct.pack(">H", 16) + jfif
    comment = b"\xff\xfe" + struct.pack(">H", 2 + padding) + bytes(padding)
    sof = b"\xff\xc0" + struct.pack(">HBHHB", 17, 8, height, width, 3) + bytes(9)
    return b"\xff\xd8" + app0 + comment + sof + b"\xff\xd9"


def webp(width: int, height: int) -> bytes:
    """An extended (VP8X) WebP header with the size."""
    body = b"\x00\x00\x00\x00" + (width - 1).to_bytes(3, "little")
    body += (height - 1).to_bytes(3, "little")
    chunk = b"VP8X" + struct.pack("<I", len(body)) + body
    return b"RIFF" + struct.pack("<I", 4 + len(chunk)) + b"WEBP" + chunk


def box(kind: bytes, *parts: bytes) -> bytes:
    body = b"".join(parts)
    return struct.pack(">I", 8 + len(body)) + kind + body


def track(handler: bytes, codec: bytes) -> bytes:
    hdlr = box(b"hdlr", bytes(8) + handler + bytes(12) + b"\x00")
    entry = box(codec, bytes(70))
    stsd = box(b"stsd", bytes(4) + struct.pack(">I", 1) + entry)
    minf = box(b"minf", box(b"stbl", stsd))
    return box(b"trak", box(b"mdia", hdlr, minf))


def mp4(
    seconds: float = 8.4,
    *,
    audio: bool = False,
    codec: bytes = b"avc1",
    brand: bytes = b"isom",
    padding: int = 0,
    metadata: bytes = b"",
) -> bytes:
    """An MP4's boxes: ftyp, a movie header with the length, a video track in
    codec, an optional sound track, the movie's metadata boxes, and an mdat of
    padding bytes."""
    ftyp = box(b"ftyp", brand + bytes(4) + brand)
    mvhd = box(b"mvhd", bytes(12) + struct.pack(">II", 1000, int(seconds * 1000)))
    tracks = track(b"vide", codec) + (track(b"soun", b"mp4a") if audio else b"")
    moov = box(b"moov", mvhd, tracks, metadata)
    return ftyp + moov + box(b"mdat", bytes(padding))


def tiff(gps: tuple[int, ...] | None) -> bytes:
    """A big-endian EXIF block: IFD0 with an orientation and, unless gps is None,
    a GPS IFD holding those tags (2 latitude, 4 longitude, 0 the version)."""
    entries = [struct.pack(">HHI", 0x0112, 3, 1) + struct.pack(">HH", 1, 0)]
    if gps is not None:
        pointer = 8 + 2 + 12 * 2 + 4
        entries.append(struct.pack(">HHII", 0x8825, 4, 1, pointer))
    ifd0 = struct.pack(">H", len(entries)) + b"".join(entries) + bytes(4)
    block = b"MM\x00\x2a" + struct.pack(">I", 8) + ifd0
    if gps is not None:
        tags = b"".join(
            struct.pack(">HHI", tag, 2, 2) + b"N\x00\x00\x00" for tag in gps
        )
        block += struct.pack(">H", len(gps)) + tags + bytes(4)
    return block


def jpeg_with(app1: bytes) -> bytes:
    """PHOTO with an APP1 segment of app1 after its SOI."""
    return b"\xff\xd8\xff\xe1" + struct.pack(">H", 2 + len(app1)) + app1 + PHOTO[2:]


def webp_with(fourcc: bytes, body: bytes) -> bytes:
    """A 1600 x 1000 WebP header with one more chunk."""
    extra = fourcc + struct.pack("<I", len(body)) + body + bytes(len(body) & 1)
    plain = webp(1600, 1000)
    riff = struct.pack("<I", struct.unpack("<I", plain[4:8])[0] + len(extra))
    return plain[:4] + riff + plain[8:] + extra


def png_with(kind: bytes, body: bytes) -> bytes:
    """A 1200 x 800 PNG with one more chunk after its IHDR."""
    plain = png(1200, 800)
    return plain[:33] + chunk(kind, body) + plain[33:]


XMP_GPS = (
    b"http://ns.adobe.com/xap/1.0/\x00"
    b"<x:xmpmeta><rdf:Description exif:GPSLatitude='0,0.0N'/></x:xmpmeta>"
)


PHOTO = jpeg(1600, 1000)


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = make_project(tmp_path / "acme")
    (root / "art").mkdir()
    (root / "art/cover.jpg").write_bytes(PHOTO)
    (root / "art/cover.mp4").write_bytes(mp4())
    monkeypatch.chdir(root)
    return root


def apply(root: Path, text: str, *flags: str) -> dict[str, Any]:
    (root / "look.yml").write_text(text)
    code, output = run("brand", "apply", "look.yml", "--json", *flags)
    result: dict[str, Any] = json.loads(output)
    assert (code == 0) == result["ok"], output
    return result


def settle(root: Path, sign_in: str, files: dict[str, bytes]) -> list[tuple[str, str]]:
    """The refusals mb check gives a project whose sign-in panel is sign_in, with
    files in brand/: (code, field) each."""
    for name, data in files.items():
        (root / "brand" / name).parent.mkdir(parents=True, exist_ok=True)
        (root / "brand" / name).write_bytes(data)
    (root / "stack.yml").write_text(
        STACK + f"brand:\n  components:\n    sign_in: {sign_in}\n"
    )
    brand = load(root)
    return [
        (check.code, check.field)
        for check in check_brand(brand.settings, brand.files)
        if not check.passed
    ]


SIGN_IN_IMAGE = "brand.components.sign_in.image"
SIGN_IN_VIDEO = "brand.components.sign_in.video"


def test_apply_copies_the_photo_and_video_and_mb_build_bakes_them(
    project: Path,
) -> None:
    apply(
        project,
        "components:\n  sign_in:\n    headline: Acme\n    image: art/cover.jpg\n"
        "    video: art/cover.mp4\n    position: 30% 60%\n",
    )

    sign_in = yaml.safe_load((project / "stack.yml").read_text())["brand"][
        "components"
    ]["sign_in"]
    assert sign_in == {
        "headline": "Acme",
        "image": "brand/sign-in.jpg",
        "video": "brand/sign-in.mp4",
        "position": "30% 60%",
    }
    assert (project / "brand/sign-in.jpg").read_bytes() == PHOTO
    folder = stage_brand(project)
    document = json.loads((folder / "brand.json").read_text())
    assert document["paths"]["sign_in_image"] == "/brand/sign-in.jpg"
    assert document["paths"]["sign_in_video"] == "/brand/sign-in.mp4"
    assert "sign_in" not in document["paths"]
    # The api reads the texts; the files are paths and the focal point is CSS.
    assert document["components"]["sign_in"] == {"headline": "Acme"}
    assert "--sign-in-position: 30% 60%;" in (folder / "look.css").read_text()
    assert (folder / "sign-in.mp4").read_bytes() == mp4()


def test_mb_build_serves_a_photo_under_the_name_of_its_kind(project: Path) -> None:
    (project / "brand").mkdir()
    (project / "brand/harbour.webp").write_bytes(webp(1600, 900))
    (project / "stack.yml").write_text(
        STACK + "brand:\n  components:\n    sign_in: {image: brand/harbour.webp}\n"
    )

    folder = stage_brand(project)

    document = json.loads((folder / "brand.json").read_text())
    assert document["paths"]["sign_in_image"] == "/brand/sign-in.webp"
    assert "sign_in_video" not in document["paths"]
    assert not (folder / "harbour.webp").exists()
    assert "--sign-in-position" not in (folder / "look.css").read_text()


def test_a_project_without_a_photo_bakes_no_sign_in_file(project: Path) -> None:
    folder = stage_brand(project)

    assert not [path for path in folder.iterdir() if path.name.startswith("sign-in")]


@pytest.mark.parametrize(
    "setting",
    [
        "brand/cover.jpg",
        "../art/cover.jpg",
        "brand/../art/cover.jpg",
        "/etc/hosts",
        "art/cover.jpg",
        "brand/sub/cover.jpg",
        "brand/Cover.jpg",
        "brand/cover.JPG",
        "brand/co ver.jpg",
        "brand/.cover.jpg",
        "brand/logo.png",
        "brand/cover.gif",
        "brand//cover.jpg",
    ],
)
def test_a_photo_that_is_not_a_project_file_under_brand_is_refused(
    project: Path, setting: str
) -> None:
    refusals = settle(project, json.dumps({"image": setting}), {})

    assert refusals == [("brand.sign_in_image_missing", SIGN_IN_IMAGE)]


@pytest.mark.parametrize(
    ("data", "code"),
    [
        (png(1600, 900), "brand.sign_in_image_type"),
        (b"GIF89a" + bytes(64), "brand.sign_in_image_type"),
        (b"<svg xmlns='http://www.w3.org/2000/svg'/>", "brand.sign_in_image_type"),
        (jpeg(1600, 1000, padding=60_000) * 18, "brand.sign_in_image_too_large"),
        (jpeg(6000, 4000), "brand.sign_in_image_too_large"),
        (jpeg(1100, 1000), "brand.sign_in_image_too_small"),
        (jpeg(1600, 700), "brand.sign_in_image_too_small"),
    ],
)
def test_a_photo_is_known_by_its_bytes_and_held_to_its_size(
    project: Path, data: bytes, code: str
) -> None:
    refusals = settle(project, "{image: brand/sign-in.jpg}", {"sign-in.jpg": data})

    assert refusals == [(code, SIGN_IN_IMAGE)]


@pytest.mark.parametrize(
    ("name", "data"),
    [
        ("sign-in.jpg", jpeg(1200, 800)),
        ("sign-in.jpeg", jpeg(4096, 4096)),
        ("sign-in.png", png(1200, 800)),
        ("sign-in.webp", webp(1600, 1000)),
    ],
)
def test_jpeg_png_and_webp_pass(project: Path, name: str, data: bytes) -> None:
    assert settle(project, f"{{image: brand/{name}}}", {name: data}) == []


def test_a_photo_through_a_link_is_refused(project: Path, tmp_path: Path) -> None:
    (tmp_path / "outside.jpg").write_bytes(PHOTO)
    (project / "brand").mkdir()
    (project / "brand/sign-in.jpg").symlink_to(tmp_path / "outside.jpg")
    (project / "stack.yml").write_text(
        STACK + "brand:\n  components:\n    sign_in: {image: brand/sign-in.jpg}\n"
    )

    code, output = run("brand", "check", "--json")

    refusals = json.loads(output)["refusals"]
    assert code == 1
    assert [(r["code"], r["field"]) for r in refusals] == [
        ("brand.symlink", "brand/sign-in.jpg")
    ]


def test_a_photo_that_cannot_be_read_is_unreadable_not_a_link(project: Path) -> None:
    (project / "brand").mkdir()
    photo = project / "brand/sign-in.jpg"
    photo.write_bytes(PHOTO)
    photo.chmod(0)
    (project / "stack.yml").write_text(
        STACK + "brand:\n  components:\n    sign_in: {image: brand/sign-in.jpg}\n"
    )

    try:
        code, output = run("brand", "check", "--json")
    finally:
        photo.chmod(0o600)

    refusals = json.loads(output)["refusals"]
    assert code == 1
    assert [(r["code"], r["field"]) for r in refusals] == [
        ("brand.source_unreadable", "brand/sign-in.jpg")
    ]


@pytest.mark.parametrize(
    ("data", "code"),
    [
        (b"not a video", "brand.sign_in_video_type"),
        (mp4(codec=b"hvc1"), "brand.sign_in_video_type"),
        (mp4(brand=b"qt  "), "brand.sign_in_video_type"),
        (mp4()[:-20], "brand.sign_in_video_type"),
        (mp4(audio=True), "brand.sign_in_video_audio"),
        (mp4(31), "brand.sign_in_video_too_long"),
        (mp4(padding=4 * 1024 * 1024), "brand.sign_in_video_too_large"),
    ],
)
def test_a_video_is_a_silent_h264_mp4_within_its_limits(
    project: Path, data: bytes, code: str
) -> None:
    sign_in = "{image: brand/sign-in.jpg, video: brand/sign-in.mp4}"
    files = {"sign-in.jpg": PHOTO, "sign-in.mp4": data}

    assert settle(project, sign_in, files) == [(code, SIGN_IN_VIDEO)]


@pytest.mark.parametrize(
    ("name", "data"),
    [
        ("sign-in.jpg", jpeg_with(b"Exif\x00\x00" + tiff((1, 2, 3, 4)))),
        ("sign-in.jpg", jpeg_with(XMP_GPS)),
        ("sign-in.png", png_with(b"eXIf", tiff((2, 4)))),
        ("sign-in.webp", webp_with(b"EXIF", tiff((4,)))),
        ("sign-in.webp", webp_with(b"XMP ", XMP_GPS)),
    ],
)
def test_a_photo_whose_metadata_gives_a_place_is_refused(
    project: Path, name: str, data: bytes
) -> None:
    # A phone writes where a photo was taken; the panel serves it to anyone.
    refusals = settle(project, f"{{image: brand/{name}}}", {name: data})

    assert refusals == [("brand.media_metadata", SIGN_IN_IMAGE)]
    brand = load(project)
    refused = next(c for c in check_brand(brand.settings, brand.files) if not c.passed)
    assert refused.refusal().suggestion == (
        f"remove its metadata, such as exiftool -all= brand/{name}"
    )


@pytest.mark.parametrize(
    "data",
    [
        jpeg_with(b"Exif\x00\x00" + tiff(None)),
        jpeg_with(b"Exif\x00\x00" + tiff((0,))),
        jpeg_with(b"http://ns.adobe.com/xap/1.0/\x00<x:xmpmeta/>"),
    ],
)
def test_a_photo_with_metadata_but_no_place_passes(project: Path, data: bytes) -> None:
    # An orientation, a GPS block without a fix or plain XMP gives no place.
    assert settle(project, "{image: brand/sign-in.jpg}", {"sign-in.jpg": data}) == []


ENCODER = box(b"\xa9too", box(b"data", bytes(8) + b"Lavf61.7.100"))
APPLE_KEYS = box(
    b"keys",
    bytes(4) + struct.pack(">I", 1),
    box(b"mdta", b"com.apple.quicktime.location.ISO6709"),
)


@pytest.mark.parametrize(
    "metadata",
    [
        box(b"udta", box(b"\xa9xyz", b"\x00\x12\x15\xc7+00.0000+000.0000/")),
        box(b"udta", box(b"loci", bytes(16))),
        box(b"meta", box(b"hdlr", bytes(8) + b"mdta" + bytes(13)), APPLE_KEYS),
        # exiftool writes ItemList:GPSCoordinates here.
        box(
            b"udta",
            box(
                b"meta",
                bytes(4),
                box(b"hdlr", bytes(8) + b"mdir" + bytes(13)),
                box(b"ilst", box(b"\xa9xyz", box(b"data", bytes(8) + b"+0.0+0.0/"))),
            ),
        ),
    ],
)
def test_a_video_whose_metadata_gives_a_place_is_refused(
    project: Path, metadata: bytes
) -> None:
    sign_in = "{image: brand/sign-in.jpg, video: brand/sign-in.mp4}"
    files = {"sign-in.jpg": PHOTO, "sign-in.mp4": mp4(metadata=metadata)}

    assert settle(project, sign_in, files) == [("brand.media_metadata", SIGN_IN_VIDEO)]
    brand = load(project)
    refused = next(c for c in check_brand(brand.settings, brand.files) if not c.passed)
    assert "ffmpeg -i brand/sign-in.mp4 -map_metadata -1" in str(
        refused.refusal().suggestion
    )


def test_a_video_with_an_encoder_tag_passes(project: Path) -> None:
    # ffmpeg writes its name into every file it makes: that is no place.
    hdlr = box(b"hdlr", bytes(8) + b"mdir" + bytes(13))
    metadata = box(b"udta", box(b"meta", bytes(4), hdlr, box(b"ilst", ENCODER)))
    sign_in = "{image: brand/sign-in.jpg, video: brand/sign-in.mp4}"
    files = {"sign-in.jpg": PHOTO, "sign-in.mp4": mp4(metadata=metadata)}

    assert settle(project, sign_in, files) == []


def test_a_video_needs_its_file_and_a_photo(project: Path) -> None:
    refusals = settle(project, "{video: brand/sign-in.mp4}", {})

    assert refusals == [
        ("brand.sign_in_video_without_image", SIGN_IN_VIDEO),
        ("brand.sign_in_video_missing", SIGN_IN_VIDEO),
    ]


def test_apply_refuses_a_file_of_another_kind_and_writes_nothing(
    project: Path,
) -> None:
    before = (project / "stack.yml").read_text()

    result = apply(project, "components: {sign_in: {image: art/cover.mp4}}\n")

    assert [(r["code"], r["field"]) for r in result["refusals"]] == [
        ("brand.sign_in_image_type", "components.sign_in.image")
    ]
    assert (project / "stack.yml").read_text() == before
    assert not (project / "brand").exists()


@pytest.mark.parametrize("position", ["center", "top", "0% 100%", "30% 60%"])
def test_a_focal_point_is_a_keyword_or_two_percentages(
    project: Path, position: str
) -> None:
    sign_in = json.dumps({"image": "brand/sign-in.jpg", "position": position})

    assert settle(project, sign_in, {"sign-in.jpg": PHOTO}) == []


@pytest.mark.parametrize(
    "position", ["40%", "30% 60% 10%", "101% 0%", "40px 50%", "url(x)", "centre"]
)
def test_any_other_focal_point_is_refused(project: Path, position: object) -> None:
    sign_in = json.dumps({"image": "brand/sign-in.jpg", "position": position})

    assert settle(project, sign_in, {"sign-in.jpg": PHOTO}) == [
        ("brand.component", "brand.components.sign_in.position")
    ]


@pytest.mark.parametrize("value", [True, False])
def test_the_pause_button_is_true_or_false(project: Path, value: bool) -> None:
    sign_in = json.dumps({"image": "brand/sign-in.jpg", "pause_button": value})

    assert settle(project, sign_in, {"sign-in.jpg": PHOTO}) == []


@pytest.mark.parametrize("value", ["no", "false", 0, 1, None, []])
def test_any_other_pause_button_is_refused(project: Path, value: object) -> None:
    sign_in = json.dumps({"image": "brand/sign-in.jpg", "pause_button": value})

    assert settle(project, sign_in, {"sign-in.jpg": PHOTO}) == [
        ("brand.component", "brand.components.sign_in.pause_button")
    ]


@pytest.mark.parametrize(
    ("setting", "baked"), [("false", {"pause_button": False}), ("true", {})]
)
def test_mb_build_bakes_a_pause_button_only_when_it_is_left_out(
    project: Path, setting: str, baked: dict[str, object]
) -> None:
    (project / "brand").mkdir()
    (project / "brand/sign-in.jpg").write_bytes(PHOTO)
    (project / "stack.yml").write_text(
        STACK
        + "brand:\n  components:\n    sign_in: "
        + f"{{image: brand/sign-in.jpg, pause_button: {setting}}}\n"
    )

    document = json.loads((stage_brand(project) / "brand.json").read_text())

    assert document["components"]["sign_in"] == baked


@pytest.mark.parametrize("value", ["normal", "none"])
def test_the_inset_is_normal_or_none(project: Path, value: str) -> None:
    sign_in = json.dumps({"image": "brand/sign-in.jpg", "inset": value})

    assert settle(project, sign_in, {"sign-in.jpg": PHOTO}) == []


@pytest.mark.parametrize("value", ["wide", "None", True, 0, None, []])
def test_any_other_inset_is_refused(project: Path, value: object) -> None:
    sign_in = json.dumps({"image": "brand/sign-in.jpg", "inset": value})

    assert settle(project, sign_in, {"sign-in.jpg": PHOTO}) == [
        ("brand.component", "brand.components.sign_in.inset")
    ]


@pytest.mark.parametrize(
    ("setting", "baked"), [("none", {"inset": "none"}), ("normal", {})]
)
def test_mb_build_bakes_an_inset_only_when_it_is_none(
    project: Path, setting: str, baked: dict[str, object]
) -> None:
    (project / "brand").mkdir()
    (project / "brand/sign-in.jpg").write_bytes(PHOTO)
    (project / "stack.yml").write_text(
        STACK
        + "brand:\n  components:\n    sign_in: "
        + f"{{image: brand/sign-in.jpg, inset: {setting}}}\n"
    )

    document = json.loads((stage_brand(project) / "brand.json").read_text())

    assert document["components"]["sign_in"] == baked


def test_text_over_the_photo_is_measured_on_the_overlays_darkest_stop() -> None:
    palette = {mode: dict(c) for mode, c in resolve("bottle").items()}
    settings = {
        "components": {
            "sign_in": {
                "eyebrow": "Acme",
                "headline": "Acme",
                "line": "Acme",
                "image": "brand/sign-in.jpg",
            }
        }
    }
    files = {"sign-in.jpg": PHOTO}
    measured = [
        c for c in check_brand(settings, files, palette) if "over the image" in c.field
    ]
    assert [c.field.split(" ")[0] for c in measured] == [
        "dark.accent",
        "dark.ink",
        "dark.ink-secondary",
    ]

    surface = palette["dark"]["surface"]
    ground = over(surface, OVERLAY_DARKEST, "#ffffff")
    palette["dark"]["ink-secondary"] = ground
    failed = [c for c in check_brand(settings, files, palette) if not c.passed]

    assert [(c.code, c.field) for c in failed] == [
        (
            "brand.contrast",
            "dark.ink-secondary (brand.components.sign_in.line over the image)",
        )
    ]
    assert contrast(str(failed[0].suggestion), ground) >= 4.5
    # Without a photo the same texts sit on the plain surface, and only the
    # eyebrow is measured there.
    del settings["components"]["sign_in"]["image"]
    assert not [c for c in check_brand(settings, {}, palette) if "over" in c.field]


def test_over_mixes_in_srgb_as_a_browser_draws_it() -> None:
    assert over("#000000", 0.85, "#ffffff") == "#262626"
    assert over("#244a1c", 1.0, "#ffffff") == "#244a1c"


def test_headers_give_each_size_and_each_video_fact() -> None:
    assert photo_size(jpeg(1600, 1000), "jpeg") == (1600, 1000)
    assert photo_size(webp(1600, 1000), "webp") == (1600, 1000)
    assert photo_size(png(12, 8), "png") == (12, 8)
    assert photo_size(b"\xff\xd8\xff\xd9", "jpeg") is None
    facts = video_facts(mp4(8.4, audio=True))
    assert (facts.problem, facts.audio, round(facts.seconds, 1)) == (None, True, 8.4)


def test_a_changed_photo_or_video_selects_the_brand_check() -> None:
    for name in ("sign-in.jpg", "sign-in.jpeg", "sign-in.webp", "sign-in.mp4"):
        assert is_brand_input(Path("brand") / name)
    assert not is_brand_input(Path("brand/notes.txt"))


@pytest.mark.parametrize(
    ("handler", "codec"),
    [(b"sbtl", b"tx3g"), (b"meta", b"gpmd"), (b"text", b"camm")],
)
def test_a_video_with_a_track_that_is_not_video_or_sound_is_refused(
    project: Path, handler: bytes, codec: bytes
) -> None:
    # Drone and action-camera files carry GPS in a subtitle, meta or gpmd track.
    sign_in = "{image: brand/sign-in.jpg, video: brand/sign-in.mp4}"
    files = {"sign-in.jpg": PHOTO, "sign-in.mp4": mp4(metadata=track(handler, codec))}

    assert settle(project, sign_in, files) == [("brand.media_metadata", SIGN_IN_VIDEO)]


def test_a_timecode_track_passes(project: Path) -> None:
    sign_in = "{image: brand/sign-in.jpg, video: brand/sign-in.mp4}"
    files = {"sign-in.jpg": PHOTO, "sign-in.mp4": mp4(metadata=track(b"tmcd", b"tmcd"))}

    assert video_facts(files["sign-in.mp4"]).extra is None
    assert settle(project, sign_in, files) == []


@pytest.mark.parametrize(
    "data",
    [
        # An EXIF header that is not "Exif" and two NULs.
        jpeg_with(b"Exif\x00\xff" + tiff((2, 4))),
        # An unknown byte order.
        jpeg_with(b"Exif\x00\x00" + b"XX" + tiff(None)[2:]),
        # An IFD0 whose entry count runs past the block.
        jpeg_with(b"Exif\x00\x00" + tiff(None)[:8] + b"\xff\xff"),
        # A block too short to hold its header.
        jpeg_with(b"Exif\x00\x00MM"),
    ],
)
def test_a_photo_block_that_does_not_parse_is_refused(
    project: Path, data: bytes
) -> None:
    refusals = settle(project, "{image: brand/sign-in.jpg}", {"sign-in.jpg": data})

    assert refusals == [("brand.media_metadata", SIGN_IN_IMAGE)]


@pytest.mark.parametrize("depth", [9, 40, 1500])
def test_a_video_with_deeply_nested_metadata_is_refused_not_walked(
    project: Path, depth: int
) -> None:
    inner = box(b"free", bytes(4))
    for _ in range(depth):
        inner = box(b"udta", inner)
    sign_in = "{image: brand/sign-in.jpg, video: brand/sign-in.mp4}"
    files = {"sign-in.jpg": PHOTO, "sign-in.mp4": mp4(metadata=inner)}

    assert settle(project, sign_in, files) == [("brand.media_metadata", SIGN_IN_VIDEO)]


def test_a_video_whose_metadata_boxes_do_not_fit_is_refused(project: Path) -> None:
    # XMP GPS keys sit beside a child box that claims more bytes than its parent.
    overrun = struct.pack(">I", 4096) + b"free" + bytes(4)
    metadata = box(b"udta", box(b"XMP_", b"<x GPSLatitude='1'/>"), overrun)
    sign_in = "{image: brand/sign-in.jpg, video: brand/sign-in.mp4}"
    files = {"sign-in.jpg": PHOTO, "sign-in.mp4": mp4(metadata=metadata)}

    assert settle(project, sign_in, files) == [("brand.media_metadata", SIGN_IN_VIDEO)]
