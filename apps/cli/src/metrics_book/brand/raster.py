"""Drawing with resvg: an image placed in an SVG picture, and a picture as PNG.

The mark and the logo are embedded as data URIs, so an SVG and a PNG take the same
path and resvg never opens a file by name."""

import base64

import resvg_py


def image(name: str, data: bytes, x: float, y: float, w: float, h: float) -> str:
    kind = "svg+xml" if name.endswith(".svg") else "png"
    uri = f"data:image/{kind};base64,{base64.b64encode(data).decode()}"
    return f'<image href="{uri}" x="{x:g}" y="{y:g}" width="{w:g}" height="{h:g}"/>'


def picture(width: int, height: int, body: str, background: str | None = None) -> str:
    fill = (
        f'<rect width="{width}" height="{height}" fill="{background}"/>'
        if background
        else ""
    )
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" '
        f'viewBox="0 0 {width} {height}">{fill}{body}</svg>'
    )


def rasterise(svg: str, width: int, height: int) -> bytes:
    return bytes(resvg_py.svg_to_bytes(svg_string=svg, width=width, height=height))
