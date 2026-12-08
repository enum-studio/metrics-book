"""The own-font proof in Chromium (design kit, K2 and step 6).

A report's font block and a custom block's frame name the project's own font
file at the api's root-relative /brand/fonts/. Here Chromium draws both as the
stored previews and mb kit preview do: the preview opened at PUBLIC_BASE_URL
and read from the api through the renderer's rewrite of that one origin, the
report's sandboxed frame inside the api's /report-preview-frame under the
content policy the api serves there (font-src names PUBLIC_BASE_URL alone),
every request through the renderer's own request policy, and the font file
answered as the api answers it. The proof is the drawn text: the face is
loaded and a row of narrow letters is as wide as the monospaced own face draws
it, not as the fallback does.

The sign-in, consent and device pages are proved the same way for the pinned
faces, which load no CDN there: look.css and the vendored files mb build ships,
under the access pages' own content policy (design kit, step 6).
"""

import html
import re
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest
from playwright.sync_api import Browser, sync_playwright
from testkit.brand import font_file

from metrics_book.brand.fonts import PINS, block, vendored
from metrics_book.brand.look_css import stylesheet
from metrics_book.brand.tokens import frame, own_fonts, pinned_faces, tokens
from metrics_book.palettes.resolve import resolve
from metrics_book_runner.jobs import report_previews

REPOSITORY = Path(__file__).resolve().parents[4]
FRAME_SOURCE = REPOSITORY / "apps/api/src/spa/report-frame.ts"
PAGE_SOURCE = REPOSITORY / "apps/api/src/brand/page.ts"
FAMILY = "House Mono"
SETTINGS: dict[str, object] = {
    "font": "inter",
    "fonts": {
        "text": {"family": FAMILY, "files": "brand/fonts/house-mono-*.woff2"},
        "display": "text",
    },
}
FILES = {"fonts/house-mono-regular.woff2": font_file()}
PUBLIC = "http://localhost:31234"
SAMPLE = "iiiiiiiiiiiiiiiiiiii"


def frame_policy(public: str) -> str:
    """The api's /report-preview-frame policy for PUBLIC_BASE_URL, built as its
    source builds it (reportFramePolicy in apps/api/src/spa/report-frame.ts)
    from the constant read there, so the proof meets the real one."""
    found = re.search(r'REPORT_FRAME_POLICY =\s*"([^"]+)"', FRAME_SOURCE.read_text())
    assert found is not None
    return found[1].replace("font-src ", f"font-src {public}/brand/fonts/ ", 1)


def report_html() -> str:
    """A report as mb fmt writes its font block, set in the look's text face."""
    faces = own_fonts(SETTINGS, FILES)
    text = tokens(SETTINGS)["light"]["font-text"]
    return "\n".join(
        [
            "<!doctype html><html><head>",
            *block(pinned_faces(SETTINGS), "", faces),
            "</head><body>",
            f"<p id='own' style='font: 16px {html.escape(text, quote=True)}'>"
            f"{SAMPLE}</p>",
            "</body></html>",
        ]
    )


def custom_block_html() -> str:
    """A custom block's frame as look.ts writes it from brand.json's kit: each own
    file as one @font-face (look.test.tsx holds the shape), then the block."""
    kit = frame(SETTINGS, resolve("bottle"), FILES)
    rules = "".join(
        f'@font-face{{font-family:{face["family"]};src:url("{face["src"]}");'
        f"font-weight:{face['weight']};font-style:{face['style']};font-display:swap}}"
        for face in kit["faces"]  # type: ignore[union-attr]
    )
    text = kit["tokens"]["light"]["--mb-font-text"]  # type: ignore[index]
    return (
        f"<!doctype html><html><head><style>{rules}</style></head><body>"
        f"<p id='own' style='font: 16px {html.escape(text, quote=True)}'>{SAMPLE}</p>"
        "</body></html>"
    )


class Api:
    """The api as the renderer meets it: the preview frame under its policy, and
    the font file as a font with the CORS answer the api gives (brand/routes.ts)."""

    def __init__(self, inner: str, policy: str) -> None:
        self.inner = inner
        self.policy = policy
        self.requests: list[str] = []
        api = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_: Any) -> None:
                pass

            def do_GET(self) -> None:
                api.requests.append(self.path)
                if self.path.startswith("/report-preview?"):
                    body = b'<iframe src="/report-preview-frame"></iframe>'
                    self.answer(body, "text/html")
                elif self.path == "/report-preview-frame":
                    srcdoc = html.escape(api.inner, quote=True)
                    body = (
                        f'<iframe sandbox="allow-scripts" srcdoc="{srcdoc}"></iframe>'
                    )
                    self.answer(
                        body.encode(),
                        "text/html",
                        {"Content-Security-Policy": api.policy},
                    )
                elif self.path == "/brand/fonts/house-mono-regular.woff2":
                    self.answer(
                        FILES["fonts/house-mono-regular.woff2"],
                        "font/woff2",
                        {"Access-Control-Allow-Origin": "null"},
                    )
                else:
                    self.send_error(404)

            def answer(
                self, body: bytes, kind: str, headers: dict[str, str] | None = None
            ) -> None:
                self.send_response(200)
                self.send_header("Content-Type", kind)
                for name, value in (headers or {}).items():
                    self.send_header(name, value)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.origin = f"http://127.0.0.1:{self.server.server_address[1]}"

    def __enter__(self) -> "Api":
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        return self

    def __exit__(self, *_: object) -> None:
        self.server.shutdown()
        self.server.server_close()


@pytest.fixture(scope="module")
def browser() -> Iterator[Browser]:
    with sync_playwright() as started:
        launched = started.chromium.launch()
        try:
            yield launched
        finally:
            launched.close()


MEASURE = """async ([family, sample]) => {
  const own = document.getElementById('own');
  await document.fonts.ready;
  const faces = [...document.fonts].filter(
    (face) => face.family.replaceAll('"', '') === family
  );
  const probe = document.createElement('span');
  probe.textContent = sample;
  probe.style.font = '16px sans-serif';
  document.body.append(probe);
  return {
    statuses: faces.map((face) => face.status),
    checked: document.fonts.check(`16px "${family}"`),
    drawn: own.getBoundingClientRect().width,
    fallback: probe.getBoundingClientRect().width,
  };
}"""


@pytest.mark.parametrize("inner", ["report", "custom block"])
def test_a_report_and_a_custom_block_draw_the_projects_own_font(
    browser: Browser, inner: str, tmp_path: Path
) -> None:
    content = report_html() if inner == "report" else custom_block_html()
    (tmp_path / "lock.json").write_text("[]")
    with Api(content, frame_policy(PUBLIC)) as api:
        policy = report_previews.BrowserRequests(
            api.origin, "mb_pr_token123", tmp_path, (), "report", public=PUBLIC
        )
        context = browser.new_context(viewport={"width": 800, "height": 600})
        try:
            context.route("**/*", policy.handle)
            page = context.new_page()
            # The renderer's address for a preview: PUBLIC_BASE_URL, which no
            # server answers here; only the rewrite reaches the api.
            page.goto(PUBLIC + "/report-preview?theme=light")
            drawn = page.frames[2]
            drawn.wait_for_selector("#own")
            facts = drawn.evaluate(MEASURE, [FAMILY, SAMPLE])
        finally:
            context.close()
    assert "/brand/fonts/house-mono-regular.woff2" in api.requests, policy.blocked
    # Nothing at the public origin or the api was refused; the pinned faces'
    # CDN files, which no lock holds here, are the only refusals.
    assert not [
        url for url in policy.blocked if url.startswith((PUBLIC, api.origin))
    ], policy.blocked
    assert facts["statuses"] == ["loaded"], facts
    assert facts["checked"] is True
    # Twenty monospaced letters at 16px are about 192px; a sans-serif's narrow i
    # draws them in well under half that.
    assert facts["drawn"] > 2 * facts["fallback"], facts


def access_policy(public: str) -> str:
    """The access pages' content policy for PUBLIC_BASE_URL, built as
    pageContentSecurityPolicy (apps/api/src/brand/page.ts) builds it."""
    found = re.search(
        r"return `(default-src 'none'; style-src [^`]+)`;", PAGE_SOURCE.read_text()
    )
    assert found is not None
    folder = f"{public}/brand/"
    names = {"ACCESS_STYLESHEET": "access.css", "LOOK_STYLESHEET": "look.css"}
    policy = found[1].replace("${folder}", folder).replace("${media}", "")
    for constant, name in names.items():
        policy = policy.replace("${" + constant + "}", name)
    assert "${" not in policy and f"font-src {folder}fonts/;" in policy
    return policy


class AccessPages:
    """A page under the access pages' policy that loads look.css, and the files
    mb build ships beside it."""

    def __init__(self, files: dict[str, tuple[str, bytes]]) -> None:
        self.requests: list[str] = []
        served = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_: Any) -> None:
                pass

            def do_GET(self) -> None:
                served.requests.append(self.path)
                headers = {}
                if self.path == "/sign-in":
                    kind = "text/html"
                    body = (
                        '<!doctype html><link rel="stylesheet" '
                        f'href="{served.origin}/brand/look.css"><p>Sign in</p>'
                    ).encode()
                    headers["Content-Security-Policy"] = access_policy(served.origin)
                elif self.path in files:
                    kind, body = files[self.path]
                else:
                    self.send_error(404)
                    return
                self.send_response(200)
                for name, value in {**headers, "Content-Type": kind}.items():
                    self.send_header(name, value)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.origin = f"http://127.0.0.1:{self.server.server_address[1]}"

    def __enter__(self) -> "AccessPages":
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        return self

    def __exit__(self, *_: object) -> None:
        self.server.shutdown()
        self.server.server_close()


WIDTHS = """async (family) => {
  const width = async (font) => {
    const probe = document.createElement('span');
    probe.textContent = 'iiiiiiiiii mmmmmmmmmm';
    probe.style.font = font;
    document.body.append(probe);
    await document.fonts.load(font);
    await document.fonts.ready;
    return probe.getBoundingClientRect().width;
  };
  return {
    drawn: await width(`32px "${family}", monospace`),
    fallback: await width('32px monospace'),
  };
}"""


@pytest.mark.parametrize("font", list(PINS))
@pytest.mark.parametrize("scheme", ["light", "dark"])
def test_the_access_pages_draw_the_looks_pinned_face(
    browser: Browser, font: str, scheme: str
) -> None:
    css = stylesheet({"font": font}, {}, resolve("harbor"))
    files = {"/brand/look.css": ("text/css", css.encode())} | {
        file.face.src: ("font/woff2", file.read()) for file in vendored(font)
    }
    with AccessPages(files) as api:
        context = browser.new_context(color_scheme=scheme)  # type: ignore[arg-type]
        try:
            page = context.new_page()
            page.goto(api.origin + "/sign-in")
            facts = page.evaluate(WIDTHS, PINS[font].family)
        finally:
            context.close()
    assert any(
        path.startswith(f"/brand/fonts/pinned-{font}-latin-") for path in api.requests
    ), api.requests
    # Monospace draws every letter alike; the face is not that wide.
    assert abs(facts["drawn"] - facts["fallback"]) > 10, facts
