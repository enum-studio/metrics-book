"""What keeps a script, a network request or a file read out of a brand SVG.

The api serves these files and browsers open them, so each way an SVG can run
something or fetch something is refused, with the code an agent matches on."""

import pytest
from brand_support import svg

from metrics_book.brand.svg import check_svg
from metrics_book.output import codes

FILE = "brand/logo.svg"


def refused(data: bytes) -> list[str]:
    return [refusal.code for refusal in check_svg(FILE, data)]


@pytest.mark.parametrize(
    ("body", "code"),
    [
        ("<script>alert(1)</script>", codes.SVG_ELEMENT),
        ("<foreignObject><p>x</p></foreignObject>", codes.SVG_ELEMENT),
        ('<rect width="1" height="1" onload="alert(1)"/>', codes.SVG_EVENT_HANDLER),
        ('<rect width="1" height="1" ONCLICK="alert(1)"/>', codes.SVG_EVENT_HANDLER),
        ('<use href="https://evil.example/a.svg#x"/>', codes.SVG_EXTERNAL_REFERENCE),
        ('<use href="a.svg#x"/>', codes.SVG_EXTERNAL_REFERENCE),
        ('<use href="#missing"/>', codes.SVG_EXTERNAL_REFERENCE),
        (
            '<use xmlns:xlink="http://www.w3.org/1999/xlink" '
            'xlink:href="//evil/a.svg"/>',
            codes.SVG_EXTERNAL_REFERENCE,
        ),
        ('<image href="data:image/png;base64,AAAA"/>', codes.SVG_ELEMENT),
        ('<a href="javascript:alert(1)"><rect/></a>', codes.SVG_ELEMENT),
        ('<rect style="fill:url(https://evil.example/x)"/>', codes.SVG_STYLE_URL),
        ('<rect style="fill:url(#g)"/>', codes.SVG_STYLE_URL),
        ("<style>@import url(https://evil.example/x.css)</style>", codes.SVG_ELEMENT),
        ('<rect fill="url(https://evil.example/x)"/>', codes.SVG_EXTERNAL_REFERENCE),
        ('<rect width="1" data-x="1"/>', codes.SVG_ATTRIBUTE),
    ],
)
def test_check_svg_refuses_what_runs_or_fetches(body: str, code: str) -> None:
    assert refused(svg(body=body)) == [code]


@pytest.mark.parametrize(
    "prologue",
    [
        '<!DOCTYPE svg SYSTEM "http://evil.example/x.dtd">',
        '<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]>',
        '<!doctype svg [<!ENTITY a "aaaa"><!ENTITY b "&a;&a;&a;&a;">]>',
        "<!ENTITY x 'y'>",
    ],
)
def test_check_svg_refuses_a_doctype_and_entities(prologue: str) -> None:
    assert refused(prologue.encode() + svg()) == [codes.SVG_DOCTYPE]


def test_check_svg_refuses_an_entity_hidden_in_a_utf8_file_with_a_bom() -> None:
    data = b"\xef\xbb\xbf<!DOCTYPE svg [<!ENTITY x 'y'>]>" + svg()

    assert refused(data) == [codes.SVG_DOCTYPE]


def test_check_svg_accepts_gradients_masks_and_references_inside_the_file() -> None:
    body = (
        '<defs><linearGradient id="g">'
        '<stop offset="0" stop-color="#000"/></linearGradient>'
        '<clipPath id="c"><rect width="5" height="5"/></clipPath></defs>'
        '<title>mark</title><g clip-path="url(#c)">'
        '<rect width="9" height="9" fill="url(#g)"/><use href="#c"/></g>'
    )

    assert refused(svg(body=body)) == []


def test_check_svg_refuses_a_file_that_is_not_svg() -> None:
    assert refused(b"<html></html>") == [codes.SVG_ROOT]
    assert refused(b"not xml") == [codes.SVG_NOT_XML]
    assert refused(b"\xff\xfe<svg/>") == [codes.SVG_NOT_UTF8]


def test_check_svg_refuses_more_than_100_kilobytes() -> None:
    assert refused(svg(body="<title>" + "x" * 100_000 + "</title>")) == [
        codes.SVG_TOO_LARGE
    ]


def test_a_refusal_names_the_file_the_rule_and_a_fix() -> None:
    (refusal,) = check_svg(FILE, svg(body="<script>1</script>"))

    assert (refusal.field, refusal.value) == (FILE, "<script>")
    assert "shapes, paths, groups" in refusal.rule
    assert refusal.suggestion is not None


@pytest.mark.parametrize("element", ["text", "tspan"])
def test_check_svg_refuses_text_since_an_img_cannot_load_a_font(element: str) -> None:
    (refusal,) = check_svg(FILE, svg(body=f"<{element}>Acme</{element}>"))

    assert refusal.code == "brand.logo.text"
    assert refusal.suggestion == "convert text to outlines"
