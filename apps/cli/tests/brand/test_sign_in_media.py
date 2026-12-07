"""The sign-in panel's photo and video: `components.sign_in.image`, `.video` and
`.position`, held by mb check, set by mb brand apply and baked by mb build. Every
file here is synthetic: headers and boxes, never someone's photo."""

import json
import struct
from pathlib import Path
from typing import Any

import pytest
import yaml
from brand_support import STACK, make_project, png, run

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
    seconds: float = 6.2,
    *,
    audio: bool = False,
    codec: bytes = b"avc1",
    brand: bytes = b"isom",
    padding: int = 0,
) -> bytes:
    """An MP4's boxes: ftyp, a movie header with the length, a video track in
    codec, an optional sound track, and an mdat of padding bytes."""
    ftyp = box(b"ftyp", brand + bytes(4) + brand)
    mvhd = box(b"mvhd", bytes(12) + struct.pack(">II", 1000, int(seconds * 1000)))
    tracks = track(b"vide", codec) + (track(b"soun", b"mp4a") if audio else b"")
    return ftyp + box(b"moov", mvhd, tracks) + box(b"mdat", bytes(padding))


PHOTO = jpeg(1900, 1248)


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = make_project(tmp_path / "acme")
    (root / "art").mkdir()
    (root / "art/runners.jpg").write_bytes(PHOTO)
    (root / "art/runners.mp4").write_bytes(mp4())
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
        "components:\n  sign_in:\n    headline: Acme\n    image: art/runners.jpg\n"
        "    video: art/runners.mp4\n    position: 40% 50%\n",
    )

    sign_in = yaml.safe_load((project / "stack.yml").read_text())["brand"][
        "components"
    ]["sign_in"]
    assert sign_in == {
        "headline": "Acme",
        "image": "brand/sign-in.jpg",
        "video": "brand/sign-in.mp4",
        "position": "40% 50%",
    }
    assert (project / "brand/sign-in.jpg").read_bytes() == PHOTO
    folder = stage_brand(project)
    document = json.loads((folder / "brand.json").read_text())
    assert document["paths"]["sign_in_image"] == "/brand/sign-in.jpg"
    assert document["paths"]["sign_in_video"] == "/brand/sign-in.mp4"
    assert "sign_in" not in document["paths"]
    # The api reads the texts; the files are paths and the focal point is CSS.
    assert document["components"]["sign_in"] == {"headline": "Acme"}
    assert "--sign-in-position: 40% 50%;" in (folder / "look.css").read_text()
    assert (folder / "sign-in.mp4").read_bytes() == mp4()


def test_mb_build_serves_a_photo_under_the_name_of_its_kind(project: Path) -> None:
    (project / "brand").mkdir()
    (project / "brand/promenade.webp").write_bytes(webp(1600, 900))
    (project / "stack.yml").write_text(
        STACK + "brand:\n  components:\n    sign_in: {image: brand/promenade.webp}\n"
    )

    folder = stage_brand(project)

    document = json.loads((folder / "brand.json").read_text())
    assert document["paths"]["sign_in_image"] == "/brand/sign-in.webp"
    assert "sign_in_video" not in document["paths"]
    assert not (folder / "promenade.webp").exists()
    assert "--sign-in-position" not in (folder / "look.css").read_text()


def test_a_project_without_a_photo_bakes_no_sign_in_file(project: Path) -> None:
    folder = stage_brand(project)

    assert not [path for path in folder.iterdir() if path.name.startswith("sign-in")]


@pytest.mark.parametrize(
    "setting",
    [
        "brand/runners.jpg",
        "../art/runners.jpg",
        "brand/../art/runners.jpg",
        "/etc/hosts",
        "art/runners.jpg",
        "brand/sub/runners.jpg",
        "brand/Runners.jpg",
        "brand/runners.JPG",
        "brand/run ners.jpg",
        "brand/.runners.jpg",
        "brand/logo.png",
        "brand/runners.gif",
        "brand//runners.jpg",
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
        (jpeg(1900, 1248, padding=60_000) * 18, "brand.sign_in_image_too_large"),
        (jpeg(6000, 4000), "brand.sign_in_image_too_large"),
        (jpeg(1100, 1248), "brand.sign_in_image_too_small"),
        (jpeg(1900, 700), "brand.sign_in_image_too_small"),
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
        ("sign-in.webp", webp(1900, 1248)),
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

    result = apply(project, "components: {sign_in: {image: art/runners.mp4}}\n")

    assert [(r["code"], r["field"]) for r in result["refusals"]] == [
        ("brand.sign_in_image_type", "components.sign_in.image")
    ]
    assert (project / "stack.yml").read_text() == before
    assert not (project / "brand").exists()


@pytest.mark.parametrize("position", ["center", "top", "0% 100%", "40% 50%"])
def test_a_focal_point_is_a_keyword_or_two_percentages(
    project: Path, position: str
) -> None:
    sign_in = json.dumps({"image": "brand/sign-in.jpg", "position": position})

    assert settle(project, sign_in, {"sign-in.jpg": PHOTO}) == []


@pytest.mark.parametrize(
    "position", ["40%", "40% 50% 10%", "101% 0%", "40px 50%", "url(x)", "centre"]
)
def test_any_other_focal_point_is_refused(project: Path, position: object) -> None:
    sign_in = json.dumps({"image": "brand/sign-in.jpg", "position": position})

    assert settle(project, sign_in, {"sign-in.jpg": PHOTO}) == [
        ("brand.component", "brand.components.sign_in.position")
    ]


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
    assert over("#012533", 1.0, "#ffffff") == "#012533"


def test_headers_give_each_size_and_each_video_fact() -> None:
    assert photo_size(jpeg(1900, 1248), "jpeg") == (1900, 1248)
    assert photo_size(webp(1900, 1248), "webp") == (1900, 1248)
    assert photo_size(png(12, 8), "png") == (12, 8)
    assert photo_size(b"\xff\xd8\xff\xd9", "jpeg") is None
    facts = video_facts(mp4(6.2, audio=True))
    assert (facts.problem, facts.audio, round(facts.seconds, 1)) == (None, True, 6.2)


def test_a_changed_photo_or_video_selects_the_brand_check() -> None:
    for name in ("sign-in.jpg", "sign-in.jpeg", "sign-in.webp", "sign-in.mp4"):
        assert is_brand_input(Path("brand") / name)
    assert not is_brand_input(Path("brand/notes.txt"))
