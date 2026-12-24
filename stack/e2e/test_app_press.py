"""One press of an app's action, from the api to an app on this machine and back.

Every other test of the path stands something in for a part of it. Here a person
presses on a running development stack, `mb apps try --queued` runs as a person runs
it, and Sent is read through the api
(docs/specs/2026-12-23-apps-and-their-contracts.md, D15).

The app is a server of this test. It checks the signature and the envelope by itself,
as an app in any language must, and not with the sender's functions.
"""

import base64
import hashlib
import hmac
import json
import subprocess
import threading
import time
from collections.abc import Iterator
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from uuid import uuid4

import bootstrap_prepare
import pytest
from e2e_support import MB, E2eStack, local, running_stack

APP = "purchasing"
ACTION = f"{APP}_receive_order"
PERSON = "dev@metrics-book.test"
KEY = b"synthetic-signing-key-of-32-byte"
# What the app does with each order.
RECEIVED, CUT, CLOSED = "PO-1042", "PO-1043", "PO-1044"
REFUSAL = "The order is closed."
# Well past the ten seconds one answer may take.
TRY_SECONDS = 120


class PurchasingApp(ThreadingHTTPServer):
    """The app on the developer's machine, for one stack."""

    def __init__(self) -> None:
        super().__init__(("127.0.0.1", 0), Operation)
        self.stack = ""
        self.calls: list[dict[str, Any]] = []

    @property
    def origin(self) -> str:
        return f"http://127.0.0.1:{self.server_address[1]}"

    def about(self, order: str) -> list[dict[str, Any]]:
        """Every request that named this order, refused ones too."""
        return [call for call in self.calls if call["body"].get("key") == order]


class Operation(BaseHTTPRequestHandler):
    server: PurchasingApp

    def log_message(self, *_: object) -> None:
        pass

    def do_POST(self) -> None:
        body = self.rfile.read(int(self.headers["Content-Length"]))
        problem = self.problem(body)
        call = {"path": self.path, "problem": problem, "body": json.loads(body)}
        self.server.calls.append(call)
        if problem is not None:
            self.answer(401, problem)
        elif call["body"]["key"] == CUT:
            # The app dies here: a status, a header, and no end of the headers.
            self.wfile.write(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n")
        elif call["body"]["key"] == CLOSED:
            self.answer(409, REFUSAL)
        else:
            self.answer(200, "Received.")

    def answer(self, status: int, message: str) -> None:
        said = json.dumps({"message": message}).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(said)))
        self.end_headers()
        self.wfile.write(said)

    def problem(self, body: bytes) -> str | None:
        """Why this is no call that Metrics Book signed for this app, or None."""
        send_id = self.headers["webhook-id"] or ""
        at = self.headers["webhook-timestamp"] or ""
        mac = hmac.new(KEY, f"{send_id}.{at}.".encode() + body, hashlib.sha256)
        expected = "v1," + base64.b64encode(mac.digest()).decode()
        given = (self.headers["webhook-signature"] or "").split(" ")
        if not any(hmac.compare_digest(each, expected) for each in given):
            return "another signature"
        if abs(time.time() - int(at)) > 300:
            return "another time"
        claims = {
            "contract": "trial-1",
            "stack": self.server.stack,
            "origin": self.server.origin,
            "operation": "receive_order",
            "permission": "edit_orders",
            "id": send_id,
        }
        call = json.loads(body)
        wrong = [name for name, value in claims.items() if call.get(name) != value]
        return f"another {', '.join(wrong)}" if wrong else None


def prepare(root: Path) -> None:
    """An app as a person declares one, and its two secrets for the dev stack."""
    bootstrap_prepare.prepare(root)
    local(root, "apps", "new", APP)
    signing_key = base64.b64encode(KEY).decode()
    (root / ".env.local").write_text(
        f"SOURCES__{APP.upper()}__TOKEN=synthetic-feed-token\n"
        f"CONNECTION__{APP.upper()}__SIGNING_KEY=whsec_{signing_key}\n"
    )


@dataclass(frozen=True)
class Pressed:
    running: E2eStack
    app: PurchasingApp

    def press(self, order: str) -> str:
        """The send of one press, which waits: the stack itself delivers none."""
        client = self.running.signed_in_client(PERSON)
        response = client.post(
            f"/api/v1/actions/{ACTION}",
            json={"entity_key": order, "fields": {}, "press_id": str(uuid4())},
        )
        assert response.status_code == 202, response.text
        send_id: str = response.json()["send_id"]
        assert self.sent(send_id)["status"] == "pending"
        assert self.app.about(order) == []
        return send_id

    def deliver(self) -> tuple[int, dict[str, Any]]:
        """`mb apps try --queued --json`: how it exits and what it prints."""
        completed = subprocess.run(
            [
                *(str(MB), "apps", "try", APP, "--queued"),
                *("--app", f"{APP}={self.app.origin}", "--json"),
            ],
            cwd=self.running.root,
            capture_output=True,
            text=True,
            check=False,
            timeout=TRY_SECONDS,
        )
        try:
            document: dict[str, Any] = json.loads(completed.stdout)
        except ValueError:
            pytest.fail(
                f"mb apps try exited {completed.returncode} without JSON:\n"
                + completed.stderr[-4000:]
            )
        return completed.returncode, document

    def sent(self, send_id: str) -> dict[str, Any]:
        """The line of one send in the person's own Sent."""
        response = self.running.signed_in_client(PERSON).get("/api/v1/action-sends")
        assert response.status_code == 200, response.text
        [line] = [
            each for each in response.json()["sends"] if each["send_id"] == send_id
        ]
        found: dict[str, Any] = line
        return found

    def ends(self, order: str, outcome: str, status: int | None) -> dict[str, Any]:
        """Presses, delivers, and gives back the command's one send and Sent's line.
        A second run finds nothing, and the app heard of the order once."""
        send_id = self.press(order)
        code, document = self.deliver()
        [send] = document.get("sends") or [None]
        assert send is not None, document
        assert (send["id"], send["object"]) == (send_id, order), document
        assert (send["outcome"], send["status"]) == (outcome, status), document
        assert (code, document["ok"]) == (
            (0, True) if outcome == "done" else (1, False)
        )

        code, again = self.deliver()
        assert (code, again.get("sends")) == (0, []), again
        [call] = self.app.about(order)
        assert (call["problem"], call["body"]["id"]) == (None, send_id)
        return {"send": send, "line": self.sent(send_id), "call": call}


@pytest.fixture(scope="module")
def pressed() -> Iterator[Pressed]:
    app = PurchasingApp()
    threading.Thread(target=app.serve_forever, daemon=True).start()
    try:
        with running_stack(
            "duckdb", group="test_app_press", prepare=prepare
        ) as running:
            app.stack = running.url
            # The worker of a stack with such an action stays up, with no sender.
            running.settled()
            yield Pressed(running, app)
    finally:
        app.shutdown()
        app.server_close()


def test_a_press_ends_as_done_and_reaches_the_app_once(pressed: Pressed) -> None:
    ended = pressed.ends(RECEIVED, "done", 200)

    session = pressed.running.signed_in_client(PERSON).get("/api/auth/get-session")
    call = ended["call"]
    assert call["path"] == "/metrics-book/operations/receive_order"
    # The person who pressed, and not the one mb apps try invents without --queued.
    assert call["body"]["person"] == {
        "id": session.json()["user"]["id"],
        "attributes": {},
    }
    assert call["body"]["fields"] == {}
    line = ended["line"]
    assert (line["status"], line["effect"], line["reason"]) == ("done", "all", None)
    assert line["local"] is True
    assert (line["action"], line["on"]) == (
        ACTION,
        {"label": f"Purchasing {RECEIVED}", "visible": True},
    )


def test_an_answer_cut_inside_its_headers_ends_as_nobody_can_tell(
    pressed: Pressed,
) -> None:
    line = pressed.ends(CUT, "unknown", None)["line"]

    assert (line["status"], line["effect"]) == ("unknown", "unknown")
    assert line["reason"] == "sender_failed"
    assert line["advice"] == "Check Purchasing before you do it again."
    assert line["local"] is True


def test_a_refusal_of_the_app_says_why(pressed: Pressed) -> None:
    ended = pressed.ends(CLOSED, "refused", 409)

    # The app's own words are for who runs the command, and Sent says who refused.
    assert REFUSAL in ended["send"]["answer"]
    line = ended["line"]
    assert (line["status"], line["effect"]) == ("failed", "none")
    assert (line["reason"], line["advice"]) == (
        "destination_refused",
        "The service refused it.",
    )
    assert line["local"] is True
