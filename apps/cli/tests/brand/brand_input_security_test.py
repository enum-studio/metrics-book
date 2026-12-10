"""What the settings and the files must hold before anything draws or serves them:
a support link that is a script, a sign-in line that is not a line, and a file no
check has read reaching the renderer."""

import json
from pathlib import Path
from typing import Any

import pytest
from brand_support import HARBOR, make_project, run

from metrics_book.brand import BrandError, icons, support_link
from metrics_book.brand.assets import effective
from metrics_book.brand.check import check_brand
from metrics_book.brand.icons import render_icons
from metrics_book.brand.look import _sign_in_text
from metrics_book.brand.preview import write_preview
from metrics_book.output import codes

SECRET_IMAGE = (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">'
    '<image href="/etc/hosts" width="64" height="64"/></svg>'
)


def failed(settings: dict[str, str]) -> list[str]:
    return [c.code for c in check_brand(settings, {}) if not c.passed]


@pytest.mark.parametrize(
    "support",
    [
        "javascript:alert(1)//@a.bc",
        'https://a.example/"><script>alert(1)</script>',
        "https://a.example/'onmouseover='x",
        "https://a.example/<b>",
        "https://a.example/back\\slash",
        "https://a.example/with space",
        "https://a.example/new\nline",
        "ftp://a.example/help",
        "data:text/html,<script>1</script>",
        "https:///no-host",
        "https://",
        "//a.example/help",
        "mailto:help@acme.example",
        "a:b@c.de",
        "a/b@c.de",
        'a"b@c.de',
        "a<b>@c.de",
        "a@b",
    ],
)
def test_support_refuses_anything_that_is_not_a_plain_link_or_address(
    support: str,
) -> None:
    assert failed({"support": support}) == [codes.SUPPORT_INVALID]


@pytest.mark.parametrize(
    "support",
    ["https://intranet.acme.example/data-help?team=a&b=1#top", "help@acme.example"],
)
def test_support_accepts_a_link_and_an_address(support: str) -> None:
    assert failed({"support": support}) == []


def test_an_email_is_a_mailto_link_wherever_it_is_rendered() -> None:
    assert support_link("help@acme.example") == "mailto:help@acme.example"
    assert support_link("https://acme.example/help") == "https://acme.example/help"


def test_the_preview_shows_the_support_address_as_a_mailto_link(
    tmp_path: Path,
) -> None:
    root = make_project(tmp_path)

    write_preview(root, {"support": "help@acme.example"}, {}, HARBOR, None)

    page = (root / ".metrics_book/state/brand/preview.html").read_text()
    assert 'href="mailto:help@acme.example"' in page


@pytest.mark.parametrize(
    ("line", "expected"),
    [
        ("Sign in with your Acme account.", []),
        ("x" * 120, []),
        ("", [codes.SIGN_IN_LINE_LENGTH]),
        ("x" * 121, [codes.SIGN_IN_LINE_LENGTH]),
        ("Two\nlines", [codes.SIGN_IN_LINE_CONTROL]),
        ("Bell\x07", [codes.SIGN_IN_LINE_CONTROL]),
        ("Escape\x1b[31m", [codes.SIGN_IN_LINE_CONTROL]),
    ],
)
def test_the_sign_in_line_is_one_to_120_characters_without_control_characters(
    line: str, expected: list[str]
) -> None:
    assert failed({"sign_in_line": line}) == expected


@pytest.mark.parametrize(
    ("footer", "expected"),
    [
        ("Confidential, prepared for the named partner only. Acme Ltd.", []),
        ("x" * 200, []),
        ("", [codes.STATEMENT_FOOTER_LENGTH]),
        ("   ", [codes.STATEMENT_FOOTER_LENGTH]),
        ("x" * 201, [codes.STATEMENT_FOOTER_LENGTH]),
        ("Two\nlines", [codes.STATEMENT_FOOTER_CONTROL]),
        ("Escape\x1b[31m", [codes.STATEMENT_FOOTER_CONTROL]),
        ("Reordered \u202etext", [codes.STATEMENT_FOOTER_CONTROL]),
    ],
)
def test_the_statement_footer_is_one_to_200_characters_without_control_characters(
    footer: str, expected: list[str]
) -> None:
    assert failed({"statement_footer": footer}) == expected


@pytest.mark.parametrize("char", ["\u202e", "\u2066", "\u200b", "\u200d", "\u00ad"])
@pytest.mark.parametrize("key", ["eyebrow", "headline", "line"])
def test_the_panel_text_refuses_bidirectional_and_format_characters(
    key: str, char: str
) -> None:
    checks = _sign_in_text({key: f"Ab{char}cd"})

    assert [c.code for c in checks if not c.passed] == [codes.SIGN_IN_LINE_CONTROL]
    (control,) = (c for c in checks if c.code == codes.SIGN_IN_LINE_CONTROL)
    assert char not in (control.suggestion or "")
    assert not [c for c in _sign_in_text({key: "Plain text"}) if not c.passed]


def test_the_icon_generator_refuses_a_file_no_check_has_passed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def never(*_: object) -> bytes:
        raise AssertionError("resvg was given an unchecked file")

    monkeypatch.setattr(icons, "rasterise", never)
    files = effective({"mark.svg": SECRET_IMAGE.encode()})

    with pytest.raises(BrandError) as raised:
        render_icons(files, HARBOR)

    assert [r.code for r in raised.value.refusals] == [codes.SVG_ELEMENT]


def test_the_icon_generator_refuses_a_png_that_is_not_a_png(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(icons, "rasterise", lambda *_: pytest.fail("unchecked"))

    with pytest.raises(BrandError):
        render_icons(effective({"mark.png": b"not a png"}), HARBOR)


def test_preview_refuses_before_resvg_sees_an_unchecked_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = make_project(tmp_path / "acme", {"mark.svg": SECRET_IMAGE.encode()})
    monkeypatch.chdir(root)
    shots = ".metrics_book/state/shots"

    code, output = run("brand", "preview", "--png", shots, "--json")
    result: dict[str, Any] = json.loads(output)

    assert code == 1
    assert [r["code"] for r in result["refusals"]] == [codes.SVG_ELEMENT]
    assert not (root / shots).exists()
    assert not (root / ".metrics_book/state/brand/preview.html").exists()


def test_preview_refuses_a_setting_that_breaks_a_rule(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = make_project(tmp_path / "acme")
    block = "brand:\n  support: javascript:alert(1)//@a.bc\n"
    (root / "stack.yml").write_text((root / "stack.yml").read_text() + block)
    monkeypatch.chdir(root)

    code, output = run("brand", "preview", "--png", ".metrics_book/state/s", "--json")

    assert code == 1
    assert json.loads(output)["refusals"][0]["code"] == codes.SUPPORT_INVALID


def test_the_check_refuses_image_since_resvg_loads_the_file_it_names() -> None:
    # The reviewer showed that resvg, given an SVG directly, reads a local file
    # named by <image href>; the allowlist is what keeps that file out of it.
    assert failed_files({"logo.svg": SECRET_IMAGE.encode()}) == [codes.SVG_ELEMENT]


def failed_files(files: dict[str, bytes]) -> list[str]:
    return [c.code for c in check_brand({}, files) if not c.passed]
