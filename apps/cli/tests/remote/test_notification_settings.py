import json
import secrets
from http.server import BaseHTTPRequestHandler

from transport_security_test import listener, send
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.remote.store import LoginToken, write_login


def test_rule_changes_send_only_explicit_overrides() -> None:
    current = {
        "channels": [],
        "quiet_start": None,
        "quiet_end": None,
        "timezone": "UTC",
        "digest": "off",
        "digest_hour": 8,
        "available_channels": ["inbox", "email", "slack"],
        "rule_channels": {"sales_down": ["inbox"], "returns_up": []},
        "questions": [
            {"name": "question:asked", "label": "A question is sent to you"},
            {"name": "question:answered", "label": "A question you asked is answered"},
            {"name": "question:verified", "label": "Your answer is verified"},
        ],
        "rules": [
            {"name": name, "metric": name, "severity": "warning"}
            for name in ["sales_down", "returns_up", "orders_down"]
        ],
    }
    writes = []

    def respond(request: BaseHTTPRequestHandler) -> None:
        assert request.path == "/api/v1/me/notification-settings"
        if request.command == "PUT":
            writes.append(
                json.loads(request.rfile.read(int(request.headers["Content-Length"])))
            )
        send(request, json.dumps(current).encode())

    with listener(respond) as origin:
        write_login(
            origin,
            LoginToken(
                secrets.token_urlsafe(32),
                secrets.token_urlsafe(32),
                4_000_000_000,
                "metrics:read",
            ),
        )
        args = [
            "notifications",
            "set",
            "--url",
            origin,
            "--json",
            "--rule",
            "sales_down=email,slack",
            "--rule",
            "orders_down=none",
            "--rule",
            "returns_up=default",
        ]
        preview = CliRunner().invoke(app, [*args, "--dry-run"])
        assert preview.exit_code == 0, preview.stdout
        assert json.loads(preview.stdout)["data"]["after"]["rule_channels"] == {
            "sales_down": ["email", "slack"],
            "orders_down": [],
        }
        assert not writes
        result = CliRunner().invoke(app, args)
        assert result.exit_code == 0, result.stdout
    assert writes == [
        {
            **{
                key: current[key]
                for key in (
                    "timezone",
                    "digest",
                    "digest_hour",
                    "quiet_start",
                    "quiet_end",
                )
            },
            "rule_channels": {
                "sales_down": ["email", "slack"],
                "orders_down": [],
                "returns_up": None,
            },
        }
    ]
