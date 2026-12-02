"""The real report host, with listeners for the reviewer's browser bypasses."""

import json
import socket
import sys
import threading
import time
from pathlib import Path

from metrics_book_runner.jobs.report_previews import decoded_png, render_child
from metrics_book_runner.protection import protect_process

protect_process()
payload = json.loads(sys.stdin.buffer.read())
hits: list[str] = []
for kind, port in (
    (socket.SOCK_STREAM, 3479),
    (socket.SOCK_STREAM, 5432),
    (socket.SOCK_STREAM, 8428),
    (socket.SOCK_DGRAM, 3478),
    (socket.SOCK_DGRAM, 53),
):
    listener = socket.socket(socket.AF_INET, kind)
    listener.bind(("0.0.0.0", port))
    listener.settimeout(0.1)
    if kind == socket.SOCK_STREAM:
        listener.listen()

    def listen(
        server: socket.socket = listener, stream: bool = kind == socket.SOCK_STREAM
    ) -> None:
        while True:
            try:
                if stream:
                    connection, _ = server.accept()
                    connection.close()
                else:
                    server.recvfrom(65536)
                hits.append(str(server.getsockname()[1]))
            except TimeoutError:
                continue

    threading.Thread(target=listen, daemon=True).start()

started = time.monotonic()
png = render_child(
    payload["api"],
    payload["token"],
    payload["path"],
    "light",
    Path("/opt/preview-assets"),
    datasets=("ecommerce_site",),
    timeout_seconds=30,
)
decoded_png(png)
assert not hits, hits
sys.stderr.write(
    json.dumps(
        {
            "listener_hits": len(hits),
            "render_seconds": round(time.monotonic() - started, 3),
        }
    )
)
sys.stdout.buffer.write(png)
