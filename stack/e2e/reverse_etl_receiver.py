"""Synthetic GitHub responses and replay-safe HTTPS effects, never a real sink."""

import hashlib
import json
import ssl
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path("/fixture")
LOCK = threading.Lock()
EVENTS: list[dict[str, object]] = []
EFFECTS: dict[str, object] = {}
ACTION_EVENTS: list[dict[str, object]] = []


def save(name: str, value: object) -> None:
    temporary = Path("/observations") / (name + ".new")
    temporary.write_text(json.dumps(value))
    temporary.replace(Path("/observations") / name)


class Receiver(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: object) -> None:
        return

    def reply(self, status: int, body: object) -> None:
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError, ssl.SSLEOFError):
            # A deliberate pre-checkpoint crash closes an accepted request.
            return

    def do_GET(self) -> None:
        if self.headers.get("Authorization") != "Bearer synthetic-only":
            self.reply(401, {})
            return
        replies = json.loads((ROOT / "replies.json").read_text())
        path = self.path.removeprefix("/repos/example/repository")
        with LOCK:
            EVENTS.append({"method": "GET", "path": path})
            save("events.json", EVENTS)
        answer = replies.get(path, {"status": 404, "body": {}})
        self.reply(answer.get("status", 200), answer["body"])

    def do_PUT(self) -> None:
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        authenticated = (
            self.headers.get("Authorization")
            == "synthetic-only-" + (ROOT / "expected_sync").read_text()
        )
        mode = (ROOT / "mode").read_text()
        with LOCK:
            EVENTS.append(
                {
                    "method": "PUT",
                    "path": self.path,
                    "body": body,
                    "credential_ok": authenticated,
                }
            )
            if authenticated and mode != "refuse":
                EFFECTS[self.path] = body
            save("effects.json", EFFECTS)
            save("events.json", EVENTS)
        if not authenticated:
            self.reply(401, {})
            return
        # Acceptance is persisted before the response. The test can kill the
        # actual sync child here, before dlt can checkpoint its callback.
        while (ROOT / "mode").read_text() == "hold":
            time.sleep(0.01)
        self.reply(
            400 if mode == "refuse" else 200,
            {} if mode == "refuse" else {"acknowledged_rows": 1},
        )

    def do_POST(self) -> None:
        raw = self.rfile.read(int(self.headers["Content-Length"]))
        body = json.loads(raw)
        if self.path == "/actions":
            authenticated = (
                self.headers.get("Authorization") == "Bearer synthetic-only-action"
            )
            with LOCK:
                ACTION_EVENTS.append(
                    {
                        "method": "POST",
                        "path": self.path,
                        "body": body,
                        "body_digest": hashlib.sha256(raw).hexdigest(),
                        "credential_ok": authenticated,
                    }
                )
                save("action_events.json", ACTION_EVENTS)
            while (ROOT / "action_mode").read_text() == "hold":
                time.sleep(0.01)
            self.reply(200 if authenticated else 401, {})
            return
        with LOCK:
            EVENTS.append({"method": "POST", "alert": body})
            save("events.json", EVENTS)
        self.reply(200, {})


if __name__ == "__main__":
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(ROOT / "certificate.pem", ROOT / "server_private.pem")
    server = ThreadingHTTPServer(("0.0.0.0", 443), Receiver)
    server.socket = context.wrap_socket(server.socket, server_side=True)
    server.serve_forever()
