"""What the SVG check holds beyond element names: processing instructions, escaped
and unclosed urls, a style of properties it does not know, a viewBox that crashes
a reader, and a `<use>` that expands into millions of shapes."""

import pytest
from brand_support import svg

from metrics_book.brand.check import check_brand
from metrics_book.brand.svg import check_svg, clean_svg
from metrics_book.output import codes

FILE = "brand/logo.svg"
HEAD = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">'
IMAGE = "'https://evil.example/a.png'"
SHEET = '<?xml-stylesheet href="https://evil.example/x.css"?>'


def refused(data: bytes) -> list[str]:
    return [refusal.code for refusal in check_svg(FILE, data)]


@pytest.mark.parametrize(
    "text",
    [
        SHEET + HEAD + "</svg>",
        HEAD + SHEET + "<rect/></svg>",
        HEAD + "<rect/></svg>" + SHEET,
        '<?xml version="1.0"?><?php echo 1 ?>' + HEAD + "</svg>",
    ],
)
def test_check_svg_refuses_a_processing_instruction_wherever_it_sits(
    text: str,
) -> None:
    assert refused(text.encode()) == [codes.SVG_PI]


def test_the_xml_declaration_is_not_a_processing_instruction() -> None:
    assert refused(b'<?xml version="1.0" encoding="UTF-8"?>' + svg()) == []


def test_clean_svg_stores_what_was_checked_and_nothing_else() -> None:
    original = (
        b'<?xml version="1.0" encoding="ISO-8859-1"?>\n<!-- <script>x</script> -->'
        + HEAD.encode()
        + b"<title><![CDATA[<script>alert(1)</script>]]></title><rect/></svg>\n"
    )

    cleaned = clean_svg(original)

    assert b"<!--" not in cleaned and b"CDATA" not in cleaned and b"<?" not in cleaned
    assert b"&lt;script&gt;" in cleaned
    assert refused(cleaned) == [] and clean_svg(cleaned) == cleaned


@pytest.mark.parametrize(
    ("body", "code"),
    [
        (r'<rect style="fill:u\72l(https://evil.example/x)"/>', codes.SVG_VALUE),
        (r'<rect style="mask:\75rl(https://evil.example/m)"/>', codes.SVG_VALUE),
        (r'<rect mask="u\72l(https://evil.example/m.svg#m)"/>', codes.SVG_VALUE),
        ('<rect fill="url(https://evil.example/x"/>', codes.SVG_EXTERNAL_REFERENCE),
        (
            '<rect fill="url(\'https://evil.example/x&quot;)"/>',
            codes.SVG_EXTERNAL_REFERENCE,
        ),
        ('<rect fill="url(#missing)"/>', codes.SVG_EXTERNAL_REFERENCE),
        ('<rect mask="url(//evil.example/m.svg#m)"/>', codes.SVG_EXTERNAL_REFERENCE),
        ('<rect fill="red;background:blue"/>', codes.SVG_VALUE),
        (f'<rect width="image-set({IMAGE} 1x)"/>', codes.SVG_VALUE),
        (
            f'<rect style="background-image:image-set({IMAGE} 1x)"/>',
            codes.SVG_ATTRIBUTE,
        ),
        ('<rect style="fill:red;behavior:x"/>', codes.SVG_ATTRIBUTE),
        ('<rect style="fill:expression(alert(1))"/>', codes.SVG_VALUE),
        ('<rect xmlns:x="urn:x" x:style="fill:red"/>', codes.SVG_ATTRIBUTE),
    ],
)
def test_check_svg_reads_values_with_an_allowlist_not_a_blocklist(
    body: str, code: str
) -> None:
    assert refused(svg(body=body)) == [code]


def test_check_svg_refuses_image_set_in_the_style_of_the_root_element() -> None:
    root = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" '
        "style=\"background:image-set('https://evil.example/a.png' 1x)\"><rect/></svg>"
    )

    assert refused(root.encode()) == [codes.SVG_ATTRIBUTE]


def test_check_svg_accepts_colours_and_a_style_of_allowed_properties() -> None:
    body = (
        '<rect fill="#0b6e4f" stroke="rgb(1, 2, 3)" stroke-width="2.5"/>'
        '<rect fill="none" style="fill:red;stroke-width:2"/><rect fill="currentColor"/>'
    )

    assert refused(svg(body=body)) == []


@pytest.mark.parametrize(
    "box", ["0 0 0 0", "0 0 a b", "0 0 nan nan", "0 0 -5 5", "0 0 inf 5", "0 0 5"]
)
def test_a_viewbox_that_is_not_finite_and_positive_is_refused_without_crashing(
    box: str,
) -> None:
    data = f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{box}"><rect/></svg>'

    checks = check_brand({}, {"mark.svg": clean_svg(data.encode())})

    assert [c.code for c in checks if not c.passed] == [codes.SVG_SIZE_UNKNOWN]


def test_a_width_that_is_not_a_number_is_refused_without_crashing() -> None:
    data = b'<svg xmlns="http://www.w3.org/2000/svg" width="1.2.3" height="5"/>'

    checks = check_brand({}, {"mark.svg": clean_svg(data)})

    assert [c.code for c in checks if not c.passed] == [codes.SVG_SIZE_UNKNOWN]


def levels(depth: int, fan: int) -> bytes:
    chain = ['<path id="l0" d="M0 0h1v1z"/>']
    for n in range(1, depth + 1):
        uses = "".join(f'<use href="#l{n - 1}"/>' for _ in range(fan))
        chain.append(f'<g id="l{n}">{uses}</g>')
    return svg(body=f'<defs>{"".join(chain)}</defs><use href="#l{depth}"/>')


def test_check_svg_refuses_use_chains_deeper_than_three() -> None:
    assert refused(levels(2, 2)) == []
    assert refused(levels(4, 2)) == [codes.SVG_USE_LIMIT]


def test_check_svg_refuses_the_use_bomb_without_expanding_it() -> None:
    # Ten uses on each of seven levels would draw one path 10 million times.
    assert refused(levels(7, 10)) == [codes.SVG_USE_LIMIT]


def test_check_svg_refuses_more_than_100_use_elements() -> None:
    path = '<path id="a" d="M0 0h1"/>'

    assert refused(svg(body=path + '<use href="#a"/>' * 101)) == [codes.SVG_USE_LIMIT]
    assert refused(svg(body=path + '<use href="#a"/>' * 100)) == []


@pytest.mark.parametrize(
    "body",
    [
        '<g id="z"><use href="#z"/></g>',
        '<use id="u" href="#u"/>',
        '<g id="a"><use href="#b"/></g><g id="b"><use href="#a"/></g>',
    ],
)
def test_check_svg_refuses_a_use_that_refers_to_itself(body: str) -> None:
    assert refused(svg(body=body)) == [codes.SVG_REFERENCE_CYCLE]


@pytest.mark.parametrize(
    "body",
    [
        '<mask id="m"><rect width="1" height="1" mask="url(#m)"/></mask>',
        '<clipPath id="c"><rect width="1" height="1" clip-path="url(#c)"/></clipPath>',
        '<linearGradient id="g"><stop stop-color="url(#g)"/></linearGradient>',
        '<linearGradient id="a" href="#b"/><linearGradient id="b" href="#a"/>',
        '<rect id="r" fill="url(#g)"/><linearGradient id="g"><stop stroke="url(#r)"/>'
        "</linearGradient>",
        '<mask id="m"><g><g><rect stroke="url(#p)"/></g></g></mask>'
        '<pattern id="p"><rect fill="url(#m)"/></pattern>',
    ],
)
def test_check_svg_refuses_any_reference_that_leads_back_to_itself(body: str) -> None:
    # Gradients and patterns, masks, clip paths, fill and stroke: not only <use>.
    refusals = refused(svg(body=body))

    assert codes.SVG_REFERENCE_CYCLE in refusals or codes.SVG_ELEMENT in refusals


@pytest.mark.parametrize(
    "body",
    [
        '<mask id="m"><rect width="1" height="1" mask="url(#m)"/></mask>',
        '<clipPath id="c"><rect width="1" height="1" clip-path="url(#c)"/></clipPath>',
        '<linearGradient id="g"><stop stop-color="url(#g)"/></linearGradient>',
        '<linearGradient id="a" href="#b"/><linearGradient id="b" href="#a"/>',
        '<rect id="r" fill="url(#g)"/><linearGradient id="g"><stop stroke="url(#r)"/>'
        "</linearGradient>",
    ],
)
def test_the_cycle_is_named_by_its_own_code(body: str) -> None:
    assert refused(svg(body=body)) == [codes.SVG_REFERENCE_CYCLE]


def test_a_cycle_closed_after_a_long_chain_is_found_without_recursing() -> None:
    chain = "".join(
        f'<linearGradient id="g{n}" href="#g{(n + 1) % 1500}"/>' for n in range(1500)
    )

    assert refused(svg(body=chain)) == [codes.SVG_REFERENCE_CYCLE]


def test_a_long_chain_and_a_shared_target_are_not_cycles() -> None:
    chain = "".join(
        f'<linearGradient id="g{n}" href="#g{n + 1}"/>' for n in range(1500)
    )
    diamond = (
        '<linearGradient id="d"/><linearGradient id="b" href="#d"/>'
        '<linearGradient id="c" href="#d"/><linearGradient id="a" href="#b"/>'
        '<rect fill="url(#a)"/><rect fill="url(#c)"/>'
    )

    assert refused(svg(body=chain + '<linearGradient id="g1500"/>')) == []
    assert refused(svg(body=diamond)) == []


def test_check_svg_refuses_an_element_from_another_namespace() -> None:
    for element in (
        '<x:rect xmlns:x="urn:evil" width="1"/>',
        '<rect xmlns="http://www.w3.org/1999/xhtml" width="1"/>',
        '<html:script xmlns:html="http://www.w3.org/1999/xhtml">1</html:script>',
    ):
        assert refused(svg(body=element)) == [codes.SVG_ELEMENT], element


@pytest.mark.parametrize(
    "attribute",
    [
        'width="url(#a)"',
        'd="url(https://evil.example/x)"',
        'transform="URL(#a)"',
        'points="Url( #a)"',
    ],
)
def test_check_svg_refuses_url_in_a_plain_attribute(attribute: str) -> None:
    body = f'<path id="a" d="M0 0h1"/><path {attribute}/>'

    assert codes.SVG_EXTERNAL_REFERENCE in refused(svg(body=body))
