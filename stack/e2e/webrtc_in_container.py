"""One page tries WebRTC in a headless shell, for apps_preview_security_test.py,
which runs this file inside a container of the runner image and passes in the
browser's switches. A listener on the container's own address says whether a packet
came. Standard library and Playwright alone, since the image has no `mb`.

Its one argument is JSON: `arguments` (the browser's switches), `page` (the script
that tries WebRTC, with STUNHOST and STUNPORT to fill in), `port` (where to serve
the page, which `arguments` also name as the proxy) and `watched` (seconds). It
prints one line of JSON.
"""

import json
import socket
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from playwright.sync_api import sync_playwright


def own_address() -> str:
    """This machine's address that is not loopback, which a browser does send to."""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
        # Choosing a route sends nothing.
        probe.connect(("192.0.2.1", 9))
        address: str = probe.getsockname()[0]
    return address


def listener() -> socket.socket:
    heard = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    heard.bind(("0.0.0.0", 0))
    return heard


def reached(heard: socket.socket) -> bool:
    heard.setblocking(False)
    try:
        heard.recvfrom(2048)
    except BlockingIOError:
        return False
    return True


def hears_itself(address: str) -> bool:
    """Whether a listener gets a plain packet sent to this machine's address."""
    with listener() as heard, socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as out:
        out.sendto(b"x", (address, heard.getsockname()[1]))
        heard.settimeout(5)
        try:
            heard.recvfrom(2048)
        except TimeoutError:
            return False
        return True


class Served(ThreadingHTTPServer):
    """The page, and the proxy the browser is told to use: both answer every
    address with the page."""

    def __init__(self, port: int, page: bytes) -> None:
        super().__init__(("127.0.0.1", port), Answer)
        self.page = page


class Answer(BaseHTTPRequestHandler):
    server: Served

    def log_message(self, *_: object) -> None:
        pass

    def do_GET(self) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.send_header("Content-Length", str(len(self.server.page)))
        self.end_headers()
        self.wfile.write(self.server.page)


def main() -> None:
    given = json.loads(sys.argv[1])
    address = own_address()
    itself = hears_itself(address)
    with listener() as heard:
        script = given["page"].replace("STUNHOST", address)
        script = script.replace("STUNPORT", str(heard.getsockname()[1]))
        server = Served(
            given["port"], f"<!doctype html><script>{script}</script>".encode()
        )
        threading.Thread(target=server.serve_forever, daemon=True).start()
        with sync_playwright() as driver:
            browser = driver.chromium.launch(headless=True, args=given["arguments"])
            try:
                page = browser.new_page()
                page.goto(f"http://127.0.0.1:{given['port']}/")
                # The page did try: else no packet would prove nothing.
                page.wait_for_function("document.title === 'tried'")
                sent = False
                until = time.monotonic() + given["watched"]
                while not sent and time.monotonic() < until:
                    page.wait_for_timeout(100)
                    sent = reached(heard)
                told = {
                    "heard_itself": itself,
                    "sent": sent,
                    "state": page.evaluate("peer.iceGatheringState"),
                    "candidates": page.evaluate("window.candidates"),
                    "address": address,
                    "interfaces": [name for _, name in socket.if_nameindex()],
                }
            finally:
                browser.close()
        server.shutdown()
        server.server_close()
    print(json.dumps(told))


if __name__ == "__main__":
    main()
