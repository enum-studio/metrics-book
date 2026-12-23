import asyncio
import json
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread

import pytest

from metrics_book.project.notification_operations import NOTIFICATION_OPERATIONS
from metrics_book_runner import sync_sender
from metrics_book_runner.notify_lane import send_notification


def test_only_fixed_hosts_paths_and_methods_bind() -> None:
    for descriptor in NOTIFICATION_OPERATIONS:
        sync_sender.SyncSender(descriptor, descriptor.origin)
        for changed in (
            replace(descriptor, origin="https://attacker.example"),
            replace(descriptor, path="/arbitrary"),
            replace(descriptor, method="PUT"),
        ):
            with pytest.raises(ValueError):
                sync_sender.SyncSender(changed, changed.origin)
        with pytest.raises(ValueError):
            sync_sender.SyncSender(descriptor, "https://attacker.example")


@pytest.fixture
def receiver(monkeypatch: pytest.MonkeyPatch):
    requests: list[tuple[str, bytes]] = []
    responses = {
        "/emails": b'{"id":"email-id"}',
        "/api/users.lookupByEmail": b'{"ok":true,"user":{"id":"U12345"}}',
        "/api/chat.postMessage": b'{"ok":true}',
    }

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            return

        def do_POST(self) -> None:
            body = self.rfile.read(int(self.headers["Content-Length"]))
            requests.append((self.path, body))
            response = responses[self.path]
            self.send_response(200)
            self.send_header("Content-Length", str(len(response)))
            self.end_headers()
            self.wfile.write(response)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()

    async def resolve(host: str) -> list[str]:
        assert host in {"api.resend.com", "slack.com"}
        return ["8.8.8.8"]

    async def connect(address: str, host: str):
        assert address == "8.8.8.8"
        return await asyncio.open_connection("127.0.0.1", server.server_port)

    monkeypatch.setattr(sync_sender, "_resolve", resolve)
    monkeypatch.setattr(sync_sender, "_connect", connect)
    try:
        yield requests, responses
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def test_local_delivery_uses_email_then_slack_dm_without_withheld_values(
    receiver,
) -> None:
    requests, _ = receiver
    items = [
        {
            "rule": "sales_down",
            "severity": "warning",
            "metric": "shop.sales",
            "period": "2026-11-01",
            "withheld": True,
            "value": "never-send",
            "change": "never-send",
            "group": {"secret": "never-send"},
            "link": "/catalog/metrics/shop/sales",
        }
    ]
    for channel in ("email", "slack"):
        assert (
            asyncio.run(
                send_notification(
                    channel,
                    "person@example.test",
                    items,
                    credentials={
                        "NOTIFY__EMAIL__API_KEY": "synthetic-token",
                        "NOTIFY__SLACK__TOKEN": "synthetic-token",
                    },
                    email_from="alerts@example.test",
                    public_base_url="https://metrics.example",
                    key="delivery",
                    total=1,
                )
            )
            == "ok"
        )
    assert [path for path, _ in requests] == [
        "/emails",
        "/api/users.lookupByEmail",
        "/api/chat.postMessage",
    ]
    assert all(b"never-send" not in body for _, body in requests)
    assert all(b"more notification" not in body for _, body in requests)
    assert requests[1][1] == b"email=person%40example.test"
    assert json.loads(requests[2][1])["channel"] == "U12345"


def test_an_app_s_title_reaches_nobody_as_a_link(receiver) -> None:
    requests, _ = receiver
    title = (
        "Pay at evil1.example.com or ask ap@example.org, 1.5 units, "
        "cafe\u0301.example or shop\u3002example"
    )
    items = [
        {
            "kind": "work",
            "withheld": False,
            "label": "Purchasing: Orders to approve",
            "title": title,
            "due": None,
            "link": "/apps/purchasing/orders/PO-1042",
        }
    ]
    for channel in ("email", "slack"):
        assert (
            asyncio.run(
                send_notification(
                    channel,
                    "person@example.test",
                    items,
                    credentials={
                        "NOTIFY__EMAIL__API_KEY": "synthetic-token",
                        "NOTIFY__SLACK__TOKEN": "synthetic-token",
                    },
                    email_from="alerts@example.test",
                    public_base_url="https://metrics.example",
                    key="delivery",
                    total=1,
                )
            )
            == "ok"
        )
    mail = json.loads(requests[0][1])
    # No dot of the title is left where a client would read a domain, and the words
    # are the app's once the zero-width spaces are taken out again.
    for part in (mail["text"], mail["html"]):
        assert "example.com" not in part
        assert "example.org" not in part
        assert "evil1.example" not in part
        assert "\u0301.example" not in part
        assert "shop\u3002example" not in part
        assert "1.5 units" in part
        assert title in part.replace("\u200b", "")
        # Our own link is left whole.
        assert "https://metrics.example/apps/purchasing/orders/PO-1042" in part
    # Slack gets the words as written, with its own linking off.
    slack = json.loads(requests[2][1])
    assert title in slack["text"]
    assert "\u200b" not in slack["text"]
    assert slack["parse"] == "none"
    assert slack["mrkdwn"] is False
    assert slack["unfurl_links"] is False


def test_providers_receive_only_links_the_project_declared(receiver) -> None:
    requests, _ = receiver
    question = "0b6f7c2e-8d1a-4c3b-9e5f-2a7d4c6b8e01"
    ui = {
        "enabled": True,
        "sections": {"off": ["catalog", "inbox", "questions"]},
        "links": {"metric": "https://bi.example.com/m/{dataset}/{name}"},
    }
    items = [
        {"withheld": True, "link": "/catalog/metrics/shop/sales"},
        {"withheld": True, "link": "https://bi.example.com/m/shop/margin"},
        {"withheld": True, "link": "https://attacker.example/m/shop/sales"},
        {"withheld": True, "link": "https://bi.example.com/m/shop/sales#@attacker"},
        {"withheld": True, "link": f"/questions/{question}"},
        {"withheld": True, "link": "/inbox"},
    ]
    for channel in ("email", "slack"):
        assert (
            asyncio.run(
                send_notification(
                    channel,
                    "person@example.test",
                    items,
                    credentials={
                        "NOTIFY__EMAIL__API_KEY": "synthetic-token",
                        "NOTIFY__SLACK__TOKEN": "synthetic-token",
                    },
                    email_from="alerts@example.test",
                    public_base_url="https://metrics.example",
                    key="delivery",
                    total=len(items),
                    ui=ui,
                )
            )
            == "ok"
        )
    sent = [json.loads(requests[0][1])["text"], json.loads(requests[2][1])["text"]]
    for text in sent:
        links = [line for line in text.splitlines() if "://" in line]
        assert links == [
            "https://bi.example.com/m/shop/sales",
            "https://bi.example.com/m/shop/margin",
        ]
        assert text.count("The details are not included in this message.") == 4
    assert all(b"attacker" not in body for _, body in requests)
    assert all(b"metrics.example" not in body for _, body in requests)


def test_missing_slack_user_and_reflected_token_are_closed_reasons(receiver) -> None:
    requests, responses = receiver
    options = {
        "credentials": {"NOTIFY__SLACK__TOKEN": "synthetic-token"},
        "email_from": "alerts@example.test",
        "public_base_url": "https://metrics.example",
        "key": "delivery",
    }
    responses["/api/users.lookupByEmail"] = b'{"ok":false,"error":"users_not_found"}'
    assert (
        asyncio.run(send_notification("slack", "person@example.test", [], **options))
        == "slack_user_not_found"
    )
    responses["/api/users.lookupByEmail"] = b'{"ok":false,"error":"synthetic-token"}'
    assert (
        asyncio.run(send_notification("slack", "person@example.test", [], **options))
        == "callback"
    )
    assert len(requests) == 2
