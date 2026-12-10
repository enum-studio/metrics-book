"""The text of a PDF that Chromium printed, by page, without a PDF library.

Chromium's PDFs draw every glyph from an embedded font whose /ToUnicode map
names the character, so the text is read the way a viewer reads it: inflate
each page's content stream, follow its font changes, and decode the glyph codes
of every `Tj` and `TJ` through that font's map. A run is the text of one
`BT ... ET` block, in the order the page painted it. The footer boxes paint
with the page, so a test drops them by their words.
"""

import re
import zlib

_OBJECT = re.compile(rb"(\d+) 0 obj\b(.*?)endobj", re.S)
_TOKEN = re.compile(
    rb"(?P<font>/(?P<name>[\w.+-]+)\s+[\d.]+\s+Tf)"
    rb"|(?P<begin>\bBT\b)"
    rb"|(?P<hex><(?P<digits>[0-9A-Fa-f\s]*)>\s*Tj)"
    rb"|(?P<array>\[(?P<items>[^\]]*)\]\s*TJ)"
)


def squash(text: str) -> str:
    """The words with no whitespace: a printed line has no space glyph where a
    gap is drawn, so a test compares what was drawn, not how it was spaced."""
    return re.sub(r"\s+", "", text)


def _stream(objects: dict[int, bytes], number: int) -> bytes:
    body = objects[number]
    start = re.search(rb"stream\r?\n", body)
    assert start is not None, number
    data = body[start.end() :]
    if b"/FlateDecode" in body[: start.start()]:
        return zlib.decompressobj().decompress(data)
    return data


def _references(text: bytes) -> list[int]:
    return [int(number) for number in re.findall(rb"(\d+) 0 R", text)]


def _cmap(objects: dict[int, bytes], number: int) -> dict[int, str]:
    """A font's /ToUnicode map from glyph code to text."""
    table = _stream(objects, number).decode("latin1")
    mapping: dict[int, str] = {}

    def text(digits: str) -> str:
        return bytes.fromhex(digits).decode("utf-16-be")

    for block in re.findall(r"beginbfchar(.*?)endbfchar", table, re.S):
        for source, target in re.findall(r"<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>", block):
            mapping[int(source, 16)] = text(target)
    for block in re.findall(r"beginbfrange(.*?)endbfrange", table, re.S):
        for low, high, target in re.findall(
            r"<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>", block
        ):
            first = text(target)
            for offset in range(int(high, 16) - int(low, 16) + 1):
                mapping[int(low, 16) + offset] = first[:-1] + chr(
                    ord(first[-1]) + offset
                )
    return mapping


def _decode(cmap: dict[int, str], digits: bytes) -> str:
    code = re.sub(rb"\s+", b"", digits).decode()
    # One byte a glyph for a Type 3 font, two for a CID font: the map's own
    # code width says which.
    width = 2 if max(cmap, default=0) < 256 else 4
    return "".join(
        cmap.get(int(code[at : at + width], 16), "")
        for at in range(0, len(code), width)
    )


def _page_objects(objects: dict[int, bytes]) -> list[int]:
    """The /Page objects in document order, from the root's /Pages tree."""
    root = next(
        number
        for number, body in objects.items()
        if re.search(rb"/Type\s*/Catalog\b", body)
    )
    tree = _references(re.search(rb"/Pages\s+(\d+ 0 R)", objects[root]).group(1))[0]  # type: ignore[union-attr]
    pages: list[int] = []

    def walk(number: int) -> None:
        body = objects[number]
        if re.search(rb"/Type\s*/Pages\b", body):
            kids = re.search(rb"/Kids\s*\[(.*?)\]", body, re.S)
            assert kids is not None
            for kid in _references(kids.group(1)):
                walk(kid)
        else:
            pages.append(number)

    walk(tree)
    return pages


def pdf_text(pdf: bytes) -> list[list[str]]:
    """Each page's text runs, in painting order."""
    objects = {int(number): body for number, body in _OBJECT.findall(pdf)}
    pages = []
    cache: dict[int, dict[int, str]] = {}
    for page in _page_objects(objects):
        body = objects[page]
        fonts: dict[bytes, dict[int, str]] = {}
        listed = re.search(rb"/Font\s*<<(.*?)>>", body, re.S)
        for name, number in re.findall(
            rb"/([\w.+-]+)\s+(\d+) 0 R", listed.group(1) if listed else b""
        ):
            unicode_map = re.search(rb"/ToUnicode\s+(\d+) 0 R", objects[int(number)])
            if unicode_map is not None:
                target = int(unicode_map.group(1))
                cache.setdefault(target, _cmap(objects, target))
                fonts[name] = cache[target]
        contents = re.search(rb"/Contents\s+(\[.*?\]|\d+ 0 R)", body, re.S)
        assert contents is not None, page
        content = b"\n".join(
            _stream(objects, n) for n in _references(contents.group(1))
        )
        runs: list[str] = []
        font: dict[int, str] = {}
        for token in _TOKEN.finditer(content):
            if token.group("font"):
                font = fonts.get(token.group("name"), {})
            elif token.group("begin"):
                runs.append("")
            elif token.group("hex") and runs:
                runs[-1] += _decode(font, token.group("digits"))
            elif token.group("array") and runs:
                for digits in re.findall(rb"<([0-9A-Fa-f\s]*)>", token.group("items")):
                    runs[-1] += _decode(font, digits)
        pages.append([run for run in runs if run])
    return pages
