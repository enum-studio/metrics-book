"""An SVG a project supplies is read with an allowlist, since the api serves it and
a browser would run whatever it holds. Anything not named here is refused: the
elements, the attributes, and the grammar of each value. What is stored is the
checked tree written out again (`clean_svg`), never the bytes that came in."""

import math
import re
import xml.etree.ElementTree as ElementTree

from metrics_book.output import codes
from metrics_book.output.refusal import Refusal

NAMESPACE = "http://www.w3.org/2000/svg"
XLINK = "http://www.w3.org/1999/xlink"
MAX_BYTES = 100_000
MAX_USES = 100
MAX_USE_DEPTH = 3

# The serialiser writes the SVG namespace as the default one and xlink as xlink.
ElementTree.register_namespace("", NAMESPACE)
ElementTree.register_namespace("xlink", XLINK)

ELEMENTS = frozenset(
    re.findall(
        r"\S+",
        "svg g defs title desc path rect circle ellipse line polyline polygon "
        "linearGradient radialGradient stop clipPath mask use",
    )
)
TEXT_ELEMENTS = frozenset({"text", "tspan", "textPath"})
HREF_ELEMENTS = frozenset({"use", "linearGradient", "radialGradient"})
PAINTS = frozenset({"fill", "stroke", "stop-color"})
LINKS = frozenset({"clip-path", "mask"})
# Presentation and geometry attributes only. `style` and `href` are read apart.
ATTRIBUTES = (
    PAINTS
    | LINKS
    | frozenset(
        re.findall(
            r"\S+",
            """xmlns viewBox width height x y cx cy r rx ry x1 y1 x2 y2 d points
        transform fill-opacity fill-rule stroke-width stroke-opacity stroke-linecap
        stroke-linejoin stroke-miterlimit stroke-dasharray stroke-dashoffset opacity
        clip-rule id offset stop-opacity gradientUnits gradientTransform
        clipPathUnits maskUnits preserveAspectRatio version fx fy fr spreadMethod""",
        )
    )
)
STYLE_PROPERTIES = ATTRIBUTES - {"xmlns", "viewBox", "id", "d", "points", "version"}

HEX = r"#[0-9a-fA-F]{3,8}"
COLOUR = rf"(?:{HEX}|[a-zA-Z]+|(?:rgb|rgba|hsl|hsla)\([0-9.,%\s/-]*\))"
REFERENCE = re.compile(r"url\(#([A-Za-z_][\w.:-]*)\)")
PAINT = re.compile(rf"(?:{COLOUR}|{REFERENCE.pattern}(?:\s+{COLOUR})?)")
LINK = re.compile(rf"(?:none|{REFERENCE.pattern})")
# Numbers, lists, path data, transforms and ids: no quote, no semicolon, no escape.
PLAIN = re.compile(r"[A-Za-z0-9\s.,#%()+\-/:_]*")

DOCTYPE = re.compile(r"<!\s*(DOCTYPE|ENTITY)", re.IGNORECASE)
DECLARATION = re.compile(r"\A﻿?\s*<\?xml\s[^>]*?\?>")
PROCESSING_INSTRUCTION = re.compile(r"<\?")
ALLOWED = (
    "an SVG with shapes, paths, groups, gradients, clip paths, masks, title and desc"
)


def refuse(code: str, field: str, value: str, rule: str, suggestion: str) -> Refusal:
    return Refusal(code, field, value, rule, suggestion)


def _parse(field: str, data: bytes) -> tuple[ElementTree.Element | None, list[Refusal]]:
    if len(data) > MAX_BYTES:
        return None, [
            refuse(
                codes.SVG_TOO_LARGE,
                field,
                f"{len(data)} bytes",
                f"at most {MAX_BYTES} bytes",
                "simplify the paths or export a smaller SVG",
            )
        ]
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        return None, [
            refuse(
                codes.SVG_NOT_UTF8, field, "not UTF-8", "UTF-8 text", "save as UTF-8"
            )
        ]
    # Before parsing: a DOCTYPE is where entities and external resources come from.
    if match := DOCTYPE.search(text):
        return None, [
            refuse(
                codes.SVG_DOCTYPE,
                field,
                match.group(0),
                "no DOCTYPE and no entities",
                "delete the DOCTYPE and write each character out",
            )
        ]
    # The XML declaration is the one `<?` allowed, and only first. Any other is a
    # processing instruction, which is how a stylesheet is attached.
    if PROCESSING_INSTRUCTION.search(DECLARATION.sub("", text, count=1)):
        return None, [
            refuse(
                codes.SVG_PI,
                field,
                "<?...?>",
                "no processing instructions",
                "delete every <?...?> but the XML declaration",
            )
        ]
    try:
        root = ElementTree.fromstring(text)
    except ElementTree.ParseError as error:
        return None, [
            refuse(codes.SVG_NOT_XML, field, str(error), "well-formed XML", "re-export")
        ]
    if root.tag != f"{{{NAMESPACE}}}svg":
        return None, [
            refuse(codes.SVG_ROOT, field, root.tag, "an <svg> root", "export as SVG")
        ]
    return root, []


def check_svg(field: str, data: bytes) -> list[Refusal]:
    """Why the SVG is refused, or an empty list. field names the file."""
    root, refusals = _parse(field, data)
    if root is None:
        return refusals
    ids = {element.get("id"): element for element in root.iter()}
    return _walk(field, root, ids) or _references(field, root, ids)


def clean_svg(data: bytes) -> bytes:
    """The checked SVG written out again: what is stored in place of the file that
    came in, so a comment, a CDATA section or a declaration never reaches the api.
    data must have passed check_svg."""
    root = ElementTree.fromstring(data.decode("utf-8"))
    return ElementTree.tostring(root, encoding="unicode").encode() + b"\n"


Ids = dict[str | None, ElementTree.Element]


def _walk(field: str, element: ElementTree.Element, ids: Ids) -> list[Refusal]:
    """The refusals of element and below; what is inside a refused element is not
    read, since the element is what has to go."""
    findings = _element(field, element, ids)
    if findings and findings[0].code in (codes.SVG_ELEMENT, codes.LOGO_TEXT):
        return findings
    for child in element:
        findings += _walk(field, child, ids)
    return findings


def _element(field: str, element: ElementTree.Element, ids: Ids) -> list[Refusal]:
    namespace, _, name = element.tag.rpartition("}")
    if namespace == f"{{{NAMESPACE}" and name in TEXT_ELEMENTS:
        return [
            refuse(
                codes.LOGO_TEXT,
                field,
                f"<{name}>",
                "no text: an SVG shown through <img> cannot load a web font",
                "convert text to outlines",
            )
        ]
    if namespace != f"{{{NAMESPACE}" or name not in ELEMENTS:
        return [
            refuse(
                codes.SVG_ELEMENT,
                field,
                f"<{name}>" if namespace else element.tag,
                f"only {ALLOWED}",
                f"remove <{name}>; convert text to outlines and flatten images",
            )
        ]
    findings: list[Refusal] = []
    for key, value in element.attrib.items():
        findings += _attribute(field, name, key, value, ids)
    return findings


def _attribute(
    field: str, element: str, key: str, value: str, ids: Ids
) -> list[Refusal]:
    local = key.rsplit("}", 1)[-1]
    if "\\" in value:
        return [
            refuse(
                codes.SVG_VALUE,
                field,
                f'{local}="{value[:40]}"',
                "no backslash escapes in a value",
                f"write {local} without escapes",
            )
        ]
    if key.startswith("{") and key != f"{{{XLINK}}}href":
        return [_unknown(field, element, key)]
    if local == "href":
        return _href(field, element, value, ids)
    if local == "style":
        return _style(field, value, ids)
    if local.lower().startswith("on"):
        return [
            refuse(
                codes.SVG_EVENT_HANDLER,
                field,
                f'{local}="{value[:40]}"',
                "no event handlers",
                f"remove {local}",
            )
        ]
    if key not in ATTRIBUTES:
        return [_unknown(field, element, local)]
    return _value(field, key, value, ids)


def _unknown(field: str, element: str, attribute: str) -> Refusal:
    return refuse(
        codes.SVG_ATTRIBUTE,
        field,
        f"{attribute} on <{element}>",
        "presentation attributes only",
        f"remove {attribute}",
    )


def _value(field: str, name: str, value: str, ids: Ids) -> list[Refusal]:
    """A value against the grammar of its attribute: a paint is a colour, `none`,
    `currentColor` or exactly one url(#id) of this file; a link is `none` or one
    url(#id); anything else is plain numbers, lists and path data."""
    text = value.strip()
    if name in PAINTS | LINKS:
        grammar = PAINT if name in PAINTS else LINK
        if not grammar.fullmatch(text):
            return [
                _external(field, text)
                if "url(" in text.lower()
                else _bad(field, name, text)
            ]
        reference = REFERENCE.search(text)
        return (
            [_external(field, text)]
            if reference and reference.group(1) not in ids
            else []
        )
    if "url(" in text.lower():
        return [_external(field, text)]
    return [] if PLAIN.fullmatch(text) else [_bad(field, name, text)]


def _bad(field: str, name: str, text: str) -> Refusal:
    return refuse(
        codes.SVG_VALUE,
        field,
        f'{name}="{text[:40]}"',
        f"a {name} value of numbers, colours and plain words",
        f"rewrite {name} without quotes, semicolons or functions it does not need",
    )


def _href(field: str, element: str, value: str, ids: Ids) -> list[Refusal]:
    if element in HREF_ELEMENTS and value.startswith("#") and value[1:] in ids:
        return []
    return [_external(field, value)]


def _external(field: str, value: str) -> Refusal:
    return refuse(
        codes.SVG_EXTERNAL_REFERENCE,
        field,
        value[:60],
        "references to ids inside the file only",
        "inline the shape, or point at an id in this file",
    )


def _style(field: str, value: str, ids: Ids) -> list[Refusal]:
    """A style is declarations of known properties, each value held to the grammar
    of the attribute of the same name; url() and @ never appear."""
    if "url(" in value.lower() or "@" in value:
        return [
            refuse(
                codes.SVG_STYLE_URL,
                field,
                value[:60],
                "no url() or @import in style",
                "use the fill and stroke attributes",
            )
        ]
    findings: list[Refusal] = []
    for declaration in filter(str.strip, value.split(";")):
        name, _, setting = declaration.partition(":")
        name = name.strip()
        if name not in STYLE_PROPERTIES:
            findings.append(_unknown(field, "style", name))
        else:
            findings += _value(field, name, setting, ids)
    return findings


def _references(field: str, root: ElementTree.Element, ids: Ids) -> list[Refusal]:
    """The limits on references: none leads back to itself, at most MAX_USES `<use>`
    elements, and no chain of them deeper than MAX_USE_DEPTH. A short chain of uses
    can draw millions of shapes, so the depth is measured without drawing anything."""
    if (looped := _cycle(ids)) is not None:
        return [
            refuse(
                codes.SVG_REFERENCE_CYCLE,
                field,
                f'id="{looped}" refers to itself',
                "no reference, by href, mask, clip-path, fill or stroke, that leads "
                "back to where it started",
                "delete the reference that closes the loop",
            )
        ]
    uses = [element for element in root.iter() if element.tag == f"{{{NAMESPACE}}}use"]
    if len(uses) > MAX_USES:
        return [_use_limit(field, f"{len(uses)} <use> elements", f"at most {MAX_USES}")]
    depths: dict[int, int] = {}

    def depth(element: ElementTree.Element) -> int:
        if id(element) not in depths:
            deepest = 0
            for node in element.iter():
                if node.tag == f"{{{NAMESPACE}}}use":
                    target = ids.get(_target(node))
                    if target is not None:
                        deepest = max(deepest, 1 + depth(target))
                if deepest > MAX_USE_DEPTH:
                    break
            depths[id(element)] = deepest
        return depths[id(element)]

    deepest = max((depth(use) for use in uses), default=0)
    if deepest > MAX_USE_DEPTH:
        return [
            _use_limit(field, f"{deepest} <use> levels", f"at most {MAX_USE_DEPTH}")
        ]
    return []


def _outgoing(element: ElementTree.Element) -> set[str]:
    """The ids that element, or anything inside it, refers to."""
    found: set[str] = set()
    for node in element.iter():
        for key, value in node.attrib.items():
            local = key.rsplit("}", 1)[-1]
            if local == "href" and value.startswith("#"):
                found.add(value[1:])
            elif local in PAINTS | LINKS:
                found.update(REFERENCE.findall(value))
    return found


def _cycle(ids: Ids) -> str | None:
    """An id that can be reached from itself by following references, else None.
    A depth-first walk with its own stack, since a file may chain thousands of ids."""
    edges = {name: _outgoing(element) for name, element in ids.items() if name}
    done: set[str] = set()
    for start in edges:
        if start in done:
            continue
        path: list[str] = []
        stack = [(start, iter(edges[start]))]
        path.append(start)
        while stack:
            name, targets = stack[-1]
            for target in targets:
                if target in path:
                    return target
                if target in edges and target not in done:
                    path.append(target)
                    stack.append((target, iter(edges[target])))
                    break
            else:
                done.add(name)
                path.pop()
                stack.pop()
    return None


def _target(use: ElementTree.Element) -> str | None:
    href = use.get("href") or use.get(f"{{{XLINK}}}href") or ""
    return href[1:] if href.startswith("#") else None


def _use_limit(field: str, value: str, rule: str) -> Refusal:
    return refuse(
        codes.SVG_USE_LIMIT,
        field,
        value,
        rule,
        "draw the shape once, or write out the repeats",
    )


def size_of(data: bytes) -> tuple[float, float] | None:
    """The width and height of a checked SVG: its viewBox, else its width and
    height; None when it states neither, or states one that is not finite and
    positive."""
    root = ElementTree.fromstring(data.decode("utf-8"))
    parts = re.split(r"[\s,]+", root.get("viewBox", "").strip())
    if len(parts) == 4:
        sizes = _numbers(parts[2:])
    else:
        sizes = _numbers(
            [re.sub(r"(px)?$", "", root.get(key, "")) for key in ("width", "height")]
        )
    return (sizes[0], sizes[1]) if sizes else None


def _numbers(texts: list[str]) -> list[float] | None:
    try:
        numbers = [float(text) for text in texts]
    except ValueError:
        return None
    return numbers if all(math.isfinite(n) and n > 0 for n in numbers) else None
