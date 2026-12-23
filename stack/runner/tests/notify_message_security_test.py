"""The lane sends an alert message the api rendered, and nothing else.

The database and the providers are fakes: a fake connection answers the
alert message functions, and the providers are the local receiver of
notify_delivery_security_test behind the real guarded sender.
"""

import copy
import html
import json
import logging
from collections.abc import Callable, Iterator
from contextlib import nullcontext
from types import SimpleNamespace
from typing import Any
from urllib.parse import parse_qs, quote, urlsplit

import pytest
from notify_delivery_security_test import receiver  # noqa: F401

from metrics_book.project.notification_operations import NOTIFICATION_OPERATIONS
from metrics_book.project.ui import default_ui
from metrics_book_runner import notify_lane
from metrics_book_runner.notify_lane import (
    FALLBACK_CHANGED,
    FALLBACK_FIRED,
    WITHHELD_SUBJECT,
    alert_link,
    deliver_next,
    message,
)
from metrics_book_runner.sync_sender import SendResult

HANDLE = "6a1d3c52-0000-4000-8000-000000000001"
LEGACY_HANDLE = "6a1d3c52-0000-4000-8000-000000000002"
TOKEN = "synthetic-secret-token-0123456789"
CREDENTIALS = {"NOTIFY__EMAIL__API_KEY": TOKEN, "NOTIFY__SLACK__TOKEN": TOKEN}
BASE = "https://metrics.example"
PERIOD = "2026-12-01"
STORED = f"/settings/alerts?alert=sales_down&period={PERIOD}"
METRIC_STORED = "/catalog/metrics/shop/sales"
LINK = BASE + STORED
METRIC_LINK = BASE + METRIC_STORED
HOSTILE = "https://evil.example/x *bold* <!channel> <@U123> & next\nline"
SLACK_CHANNEL, SLACK_TS = "D0123ABCD", "1766051234.000100"
SLACK_USER = "U12345"
THREAD = {"channel": SLACK_CHANNEL, "ts": SLACK_TS, "user": SLACK_USER}
POSTED = json.dumps({"ok": True, "channel": SLACK_CHANNEL, "ts": SLACK_TS}).encode()


def link_block(link: str, label: str) -> dict[str, object]:
    escaped = link.replace("&", "&amp;")
    return {
        "type": "section",
        "text": {"type": "mrkdwn", "text": f"<{escaped}|{label}>", "verbatim": True},
    }


LINK_BLOCK = link_block(LINK, "Open the alert")
METRIC_BLOCK = link_block(METRIC_LINK, "Open the metric")
SLACK_CONSTANTS = {
    "mrkdwn": False,
    "parse": "none",
    "unfurl_links": False,
    "unfurl_media": False,
}


def text(value: str) -> dict[str, object]:
    return {"type": "plain_text", "text": value, "emoji": False}


MESSAGE: list[dict[str, Any]] = [
    {"type": "header", "text": text("Sales down")},
    {
        "type": "context",
        "elements": [text("Net sales"), text("December 2026"), text("3 over, warning")],
    },
    {
        "type": "section",
        "fields": [text(HOSTILE), text("120.50"), text("DK"), text("99")],
    },
    {"type": "section", "text": text("and 1 more over the limit.")},
    {"type": "divider"},
]
REPLY: list[dict[str, Any]] = [
    {"type": "context", "elements": [text("New over the limit")]},
    {"type": "section", "fields": [text(HOSTILE), text("140.00")]},
]
EMAIL = {
    "subject": "Sales down: December 2026",
    "text": "Sales down\n" + HOSTILE,
    "html": "<p><strong>Sales down</strong></p><table><tbody><tr><td>"
    "https://evil.example/x &lt;!channel&gt; &amp;</td><td>120.50</td></tr>"
    "</tbody></table><p>and 1 more<br>over the limit.</p>",
}


def release(**changes: object) -> dict[str, object]:
    answer: dict[str, object] = {
        "send": True,
        "channel": "slack",
        "kind": "fired",
        "outcome": "send",
        "email": "person@example.com",
        "link": STORED,
        "metric_link": METRIC_STORED,
        "payload": {"message": copy.deepcopy(MESSAGE), "reply": None},
        "slack_thread": None,
    }
    return answer | changes


def email_release(**changes: object) -> dict[str, object]:
    return release(channel="email", payload=copy.deepcopy(EMAIL)) | changes


def reply_release(**changes: object) -> dict[str, object]:
    return (
        release(
            kind="changed",
            payload={"message": None, "reply": copy.deepcopy(REPLY)},
            slack_thread=dict(THREAD),
        )
        | changes
    )


class Database:
    """The alert message and legacy functions, as sync_grant_consumer sees them."""

    def __init__(
        self,
        take: object,
        releases: list[object] | None = None,
        legacy_take: object = None,
        legacy_release: object = None,
    ) -> None:
        self.autocommit = True
        self.take = take
        self.releases = list(releases or [])
        self.legacy_take = legacy_take
        self.legacy_release = legacy_release
        self.statements: list[tuple[str, tuple[object, ...]]] = []

    def transaction(self) -> Any:
        return nullcontext()

    def execute(self, sql: str, parameters: tuple[object, ...] = ()) -> Any:
        self.statements.append((sql, parameters))
        answer: object = None
        if "alert_message_take" in sql:
            answer = self.take
        elif "alert_message_release" in sql:
            assert parameters == (HANDLE,)
            answer = self.releases.pop(0) if self.releases else None
        elif "notification_delivery_take" in sql:
            answer = self.legacy_take
        elif "notification_delivery_release" in sql:
            answer = self.legacy_release
        elif "finish" not in sql:
            raise AssertionError(sql)
        return SimpleNamespace(fetchone=lambda: (answer,))

    def functions(self) -> list[str]:
        return [sql.split("public.")[1].split("(")[0] for sql, _ in self.statements]

    def finished(self) -> list[tuple[object, ...]]:
        return [parameters for sql, parameters in self.statements if "finish" in sql]


@pytest.fixture(autouse=True)
def clock(monkeypatch: pytest.MonkeyPatch) -> SimpleNamespace:
    """The lane's own clock, so a release that never arrives costs no wait."""
    state = SimpleNamespace(now=0.0, sleeps=0)

    def sleep(seconds: float) -> None:
        state.now += seconds
        state.sleeps += 1

    monkeypatch.setattr(
        notify_lane,
        "time",
        SimpleNamespace(monotonic=lambda: state.now, sleep=sleep),
    )
    return state


@pytest.fixture
def providers(receiver):  # noqa: F811
    requests, responses = receiver
    responses["/api/chat.postMessage"] = POSTED
    return requests, responses


def deliver(database: Database, **changes: Any) -> bool:
    options: dict[str, Any] = {
        "enabled": ("email", "slack"),
        "credentials": CREDENTIALS,
        "email_from": "alerts@example.com",
        "public_base_url": BASE,
        "ui": default_ui(None),
    } | changes
    return deliver_next(database, **options)  # type: ignore[arg-type]


def sent(one: dict[str, object], **changes: Any) -> Database:
    database = Database({"handle": HANDLE}, [None, one])
    assert deliver(database, **changes) is True
    return database


def strings(value: object, parent: object = None) -> Iterator[tuple[object, str]]:
    """Every string in a JSON value with the object that holds it."""
    if isinstance(value, dict):
        for each in value.values():
            yield from strings(each, value)
    elif isinstance(value, list):
        for each in value:
            yield from strings(each, parent)
    elif isinstance(value, str):
        yield parent, value


def test_only_the_three_core_operations_reach_their_fixed_addresses(
    providers, monkeypatch: pytest.MonkeyPatch
) -> None:
    requests, _ = providers
    used: list[tuple[str, str, str]] = []
    real = notify_lane.SyncSender

    class Recording(real):  # type: ignore[misc, valid-type]
        def __init__(self, descriptor: Any, origin: str) -> None:
            used.append((descriptor.name, origin, descriptor.path))
            super().__init__(descriptor, origin)

    monkeypatch.setattr(notify_lane, "SyncSender", Recording)
    for one in (release(), reply_release(), email_release()):
        sent(one)
    declared = {each.name: (each.origin, each.path) for each in NOTIFICATION_OPERATIONS}
    assert {name for name, _, _ in used} == {
        "resend_email",
        "slack_lookup",
        "slack_message",
    }
    assert all(declared[name] == (origin, path) for name, origin, path in used)
    assert [path for path, _ in requests] == [
        "/api/users.lookupByEmail",
        "/api/chat.postMessage",
        "/api/users.lookupByEmail",
        "/api/chat.postMessage",
        "/emails",
    ]


def test_the_api_blocks_arrive_unchanged_and_data_stays_plain_text(
    providers,
) -> None:
    requests, _ = providers
    database = sent(release())
    assert database.functions() == [
        "alert_message_take",
        "alert_message_release",
        "alert_message_release",
        "alert_message_finish",
    ]
    assert database.finished() == [
        (
            HANDLE,
            "ok",
            json.dumps(THREAD),
        )
    ]
    assert requests[0][1] == b"email=person%40example.com"
    body = json.loads(requests[1][1])
    assert body == {
        "channel": "U12345",
        "text": FALLBACK_FIRED,
        "blocks": [*MESSAGE, LINK_BLOCK],
        **SLACK_CONSTANTS,
    }
    hostile = [holder for holder, value in strings(body) if "evil.example" in value]
    assert hostile and all(
        isinstance(holder, dict)
        and holder["type"] == "plain_text"
        and holder["text"] == HOSTILE
        for holder in hostile
    )
    # The lane's link block is the only markup in the request.
    marked = [
        holder
        for holder, _ in strings(body)
        if isinstance(holder, dict) and holder.get("type") == "mrkdwn"
    ]
    assert marked and all(holder == LINK_BLOCK["text"] for holder in marked)


def test_an_email_is_the_api_text_with_only_the_core_link_added(providers) -> None:
    requests, _ = providers
    for kind in ("fired", "changed"):
        database = sent(email_release(kind=kind))
        assert database.finished() == [
            (HANDLE, "ok", json.dumps({"email_id": "email-id"}))
        ]
    assert len(requests) == 2
    for path, raw in requests:
        assert path == "/emails"
        assert json.loads(raw) == {
            "from": "alerts@example.com",
            "to": ["person@example.com"],
            "subject": EMAIL["subject"],
            "text": EMAIL["text"] + "\n\n" + LINK,
            "html": EMAIL["html"] + f"<p>{html.escape(LINK)}</p>",
        }


WHEN = {"day": "today", "week": "this week", "month": "this month"}


def last_line(per: str, to: str) -> str:
    """The words for each place a message goes, which has a count of its own."""
    if to == "channel":
        return (
            f"This is the last message from this alert in this channel {WHEN[per]} "
            "(UTC). If it fires again, Metrics Book shows it."
        )
    return (
        f"This is the last {to} from this alert {WHEN[per]}. "
        "If it fires again, you will see it in Metrics Book."
    )


def last_block(per: str, to: str = "Slack message") -> dict[str, object]:
    return {"type": "context", "elements": [text(last_line(per, to))]}


@pytest.mark.parametrize("per", WHEN)
@pytest.mark.parametrize("outcome", ["send", "withheld"])
def test_the_last_message_a_limit_allows_ends_with_one_line_that_says_so(
    providers, per: str, outcome: str
) -> None:
    requests, _ = providers
    withheld = {} if outcome == "send" else {"outcome": "withheld", "payload": None}
    plain = [release(**withheld), email_release(**withheld)]
    if outcome == "send":
        plain.append(reply_release())
    for one in plain:
        sent(copy.deepcopy(one))
        without = json.loads(requests[-1][1])
        database = Database({"handle": HANDLE, "last": per}, [None, one])
        assert deliver(database) is True
        assert database.finished()[0][1] == "ok"
        body = json.loads(requests[-1][1])
        if "blocks" in body:
            assert body.pop("blocks") == [*without.pop("blocks"), last_block(per)]
        else:
            assert body.pop("text") == without.pop("text") + "\n\n" + last_line(
                per, "email"
            )
            assert body.pop("html") == without.pop("html") + (
                f"<p>{last_line(per, 'email')}</p>"
            )
        assert body == without


@pytest.mark.parametrize(
    "claim",
    [
        {"handle": HANDLE, "last": "year"},
        {"handle": HANDLE, "last": "<b>day</b>"},
        {"handle": HANDLE, "last": "day", "text": "x"},
        {"last": "day"},
    ],
)
def test_a_claim_names_a_known_window_or_sends_nothing(
    providers, claim: dict[str, object]
) -> None:
    requests, _ = providers
    with pytest.raises(ValueError, match="alert_message_take"):
        deliver(Database(claim, [None, release()]))
    assert requests == []


def mutate(change: Callable[[Any], object]) -> dict[str, object]:
    payload: Any = {"message": copy.deepcopy(MESSAGE), "reply": None}
    change(payload)
    return release(payload=payload)


def mutate_email(change: Callable[[Any], object]) -> dict[str, object]:
    payload: Any = copy.deepcopy(EMAIL)
    change(payload)
    return email_release(payload=payload)


def added(block: object) -> Callable[[Any], object]:
    return lambda payload: payload["message"].append(block)


REFUSED = {
    "mrkdwn object": mutate(lambda p: p["message"][3]["text"].update(type="mrkdwn")),
    "url key": mutate(lambda p: p["message"][3].update(url="https://evil.example")),
    "url in text": mutate(
        lambda p: p["message"][0]["text"].update(url="https://evil.example")
    ),
    "image block": mutate(
        added({"type": "image", "image_url": "https://evil.example/i.png"})
    ),
    "actions block": mutate(added({"type": "actions", "elements": []})),
    "accessory": mutate(lambda p: p["message"][3].update(accessory={"type": "button"})),
    "extra key": mutate(lambda p: p["message"][0].update(block_id="x")),
    "extra payload key": mutate(lambda p: p.update(thread_ts=SLACK_TS)),
    "emoji true": mutate(lambda p: p["message"][0]["text"].update(emoji=True)),
    "emoji missing": mutate(lambda p: p["message"][0]["text"].pop("emoji")),
    "header over 150": mutate(lambda p: p["message"][0]["text"].update(text="x" * 151)),
    "text over 300": mutate(lambda p: p["message"][3]["text"].update(text="x" * 301)),
    "empty text": mutate(lambda p: p["message"][3]["text"].update(text="")),
    "non-string text": mutate(lambda p: p["message"][3]["text"].update(text=5)),
    "nine blocks": mutate(lambda p: p["message"].extend([{"type": "divider"}] * 4)),
    "no blocks": mutate(lambda p: p.update(message=[])),
    "odd field count": mutate(lambda p: p["message"][2]["fields"].pop()),
    "eleven fields": mutate(
        lambda p: p["message"][2]["fields"].extend([text("x")] * 7)
    ),
    "four context elements": mutate(
        lambda p: p["message"][1]["elements"].append(text("x"))
    ),
    "nested block": mutate(
        lambda p: p["message"][2]["fields"].__setitem__(0, p["message"][3])
    ),
    "reply on a first message": mutate(lambda p: p.update(reply=MESSAGE)),
    "no message": mutate(lambda p: p.update(message=None)),
    "html attribute": mutate_email(lambda p: p.update(html='<p class="x">a</p>')),
    "html link": mutate_email(
        lambda p: p.update(html='<p><a href="https://evil.example">a</a></p>')
    ),
    "html bare a": mutate_email(lambda p: p.update(html="<a>a</a>")),
    "html image": mutate_email(lambda p: p.update(html="<img src=x>")),
    "html stray bracket": mutate_email(lambda p: p.update(html="<p>a > b</p>")),
    "subject control character": mutate_email(
        lambda p: p.update(subject="Sales\r\nBcc: someone@evil.example")
    ),
    "subject over 200": mutate_email(lambda p: p.update(subject="x" * 201)),
    "text over 8000": mutate_email(lambda p: p.update(text="x" * 8001)),
    "html over 12000": mutate_email(lambda p: p.update(html="<p>" + "x" * 12000)),
    "non-string subject": mutate_email(lambda p: p.update(subject=["Sales"])),
    "extra email key": mutate_email(lambda p: p.update(to="someone@evil.example")),
    "missing email key": mutate_email(lambda p: p.pop("html")),
    "withdrawn kind": release(kind="withdrawn", payload=None),
    "withdraw outcome": release(outcome="withdraw", payload=None),
    "withheld change": reply_release(outcome="withheld", payload=None),
    "withheld with a payload": release(outcome="withheld"),
    "change without a reference": reply_release(slack_thread=None),
    "change with a malformed reference": reply_release(
        slack_thread=THREAD | {"ts": "1766051234"}
    ),
    "change without an account": reply_release(slack_thread=THREAD | {"user": None}),
    "change with a malformed account": reply_release(
        slack_thread=THREAD | {"user": SLACK_CHANNEL}
    ),
    "change with a null reply": reply_release(payload={"message": None, "reply": None}),
    "unknown channel": release(channel="webhook"),
    "malformed metric link": release(
        link="//evil.example/x", metric_link="//evil.example/x"
    ),
}


@pytest.mark.parametrize("refused", REFUSED.values(), ids=REFUSED.keys())
def test_a_payload_outside_the_whitelist_sends_nothing(
    providers, refused: dict[str, object]
) -> None:
    requests, _ = providers
    database = sent(refused)
    assert requests == []
    assert database.finished() == [(HANDLE, "invalid", "{}")]


def test_a_reply_goes_only_to_the_stored_thread(providers) -> None:
    requests, _ = providers
    # The payload cannot name a conversation: such a key is refused above.
    database = sent(reply_release())
    assert database.finished() == [(HANDLE, "ok", "{}")]
    (looked_up, (path, raw)) = requests
    assert looked_up[:2] == ("/api/users.lookupByEmail", b"email=person%40example.com")
    assert path == "/api/chat.postMessage"
    assert json.loads(raw) == {
        "channel": SLACK_CHANNEL,
        "thread_ts": SLACK_TS,
        "text": FALLBACK_CHANGED,
        "blocks": REPLY,
        **SLACK_CONSTANTS,
    }
    # A later api's current message is checked and not sent by this lane.
    requests.clear()
    sent(reply_release(payload={"message": MESSAGE, "reply": REPLY}))
    (_, (_, raw)) = requests
    assert json.loads(raw)["blocks"] == REPLY


def test_a_reply_from_a_database_that_names_no_account_is_not_sent(providers) -> None:
    requests, _ = providers
    older = reply_release()
    del older["slack_thread"]
    older |= {"slack_channel": SLACK_CHANNEL, "slack_ts": SLACK_TS}
    assert sent(older).finished() == [(HANDLE, "invalid", "{}")]
    assert requests == []


@pytest.mark.parametrize(
    ("answer", "reason"),
    [
        (b'{"ok":true,"user":{"id":"U99999"}}', "slack_user_changed"),
        (b'{"ok":false,"error":"users_not_found"}', "slack_user_not_found"),
        (b'{"ok":false,"error":"token_revoked"}', "callback"),
    ],
)
def test_a_reply_is_not_sent_unless_the_address_finds_the_same_account(
    providers, answer: bytes, reason: str
) -> None:
    requests, responses = providers
    responses["/api/users.lookupByEmail"] = answer
    assert sent(reply_release()).finished() == [(HANDLE, reason, "{}")]
    assert [path for path, _ in requests] == ["/api/users.lookupByEmail"]


def test_a_withheld_message_carries_no_payload_text(providers) -> None:
    requests, _ = providers
    sent(release(outcome="withheld", payload=None))
    sent(email_release(outcome="withheld", payload=None))
    line = "open Metrics Book to see it"
    assert json.loads(requests[1][1])["blocks"] == [
        {"type": "section", "text": text(line)},
        LINK_BLOCK,
    ]
    assert json.loads(requests[2][1]) == {
        "from": "alerts@example.com",
        "to": ["person@example.com"],
        "subject": WITHHELD_SUBJECT,
        "text": f"{line}\n{LINK}",
        "html": f"<p>{line}<br>{html.escape(LINK)}</p>",
    }
    assert all(b"evil.example" not in raw for _, raw in requests)


def test_a_refused_release_and_a_late_review_send_nothing(
    providers, clock: SimpleNamespace
) -> None:
    requests, _ = providers
    database = Database({"handle": HANDLE}, [None, None, {"send": False}])
    assert deliver(database) is True
    assert database.finished() == []
    clock.sleeps = 0
    late = Database({"handle": HANDLE}, [])
    assert deliver(late) is True
    assert late.finished() == [(HANDLE, "sender_failed", "{}")]
    assert "notification_delivery_take" not in late.functions()
    assert 39 <= clock.sleeps <= 41
    assert requests == []


@pytest.mark.parametrize(
    ("answer", "reference"),
    [
        (POSTED, THREAD),
        (b'{"ok":true,"channel":"U0123ABCD","ts":"1766051234.000100"}', {}),
        (b'{"ok":true,"channel":"D0123ABCD","ts":"1766051234.1"}', {}),
        (b'{"ok":true,"channel":"D0123ABCD\\n","ts":"1766051234.000100"}', {}),
        (b'{"ok":true,"channel":"D0123ABCD","ts":1766051234.0001}', {}),
        (b'{"ok":true}', {}),
    ],
)
def test_a_slack_reference_is_kept_only_when_it_fits(
    providers, answer: bytes, reference: dict[str, str]
) -> None:
    _, responses = providers
    responses["/api/chat.postMessage"] = answer
    assert sent(release()).finished() == [(HANDLE, "ok", json.dumps(reference))]


EMAIL_ID = "4ef9a417-02e9-4d39-ad75-9611e0fcc33c"


@pytest.mark.parametrize(
    ("answer", "reference"),
    [
        (json.dumps({"id": EMAIL_ID}).encode(), EMAIL_ID),
        (b'{"id":"../x"}', None),
        (b'{"id":"' + b"a" * 65 + b'"}', None),
        (b'{"id":7}', None),
        (b"not json", None),
        (json.dumps({"id": TOKEN}).encode(), None),
    ],
)
def test_an_email_reference_is_kept_only_when_it_fits(
    providers, answer: bytes, reference: str | None
) -> None:
    _, responses = providers
    responses["/emails"] = answer
    kept = {} if reference is None else {"email_id": reference}
    assert sent(email_release()).finished() == [(HANDLE, "ok", json.dumps(kept))]


def test_a_failed_slack_post_is_a_callback_without_a_reference(providers) -> None:
    _, responses = providers
    responses["/api/chat.postMessage"] = b'{"ok":false,"channel":"D0123ABCD"}'
    assert sent(release()).finished() == [(HANDLE, "callback", "{}")]


@pytest.mark.parametrize(
    "unsafe",
    [
        "https://metrics.example/x|<https://evil.example>",
        "https://metrics.example/x>y",
        "https://metrics.example/x<y",
        "https://metrics.example/x y",
        "https://metrics.example/x\ny",
    ],
)
def test_a_link_that_could_end_slack_markup_is_left_out(
    providers, monkeypatch: pytest.MonkeyPatch, unsafe: str
) -> None:
    requests, _ = providers
    # The settings section is off, so the metric link is the one resolved.
    monkeypatch.setattr(notify_lane, "resolve_link", lambda *_: unsafe)
    off = default_ui({"sections": {"off": ["settings"]}})
    sent(release(), ui=off)
    sent(release(outcome="withheld", payload=None), ui=off)
    sent(email_release(), ui=off)
    assert json.loads(requests[1][1])["blocks"] == MESSAGE
    assert json.loads(requests[3][1])["blocks"] == [
        {
            "type": "section",
            "text": text("The details are not included in this message."),
        }
    ]
    assert json.loads(requests[4][1])["text"] == EMAIL["text"]
    assert all(b"evil.example>" not in raw for _, raw in requests)


@pytest.mark.parametrize(
    ("event", "posting"),
    [
        (release, "slack_message"),
        (email_release, "resend_email"),
    ],
)
def test_an_answer_that_does_not_fit_after_the_post_is_not_a_refusal(
    providers, monkeypatch: pytest.MonkeyPatch, event, posting: str
) -> None:
    real = notify_lane.SyncSender

    def answering(name: str) -> None:
        class Answering(real):  # type: ignore[misc, valid-type]
            async def send(self, *args: Any, **kwargs: Any) -> SendResult:
                if self._descriptor.name == name:
                    return SendResult("invalid", 200, 1, 1, 1)
                return await super().send(*args, **kwargs)

        monkeypatch.setattr(notify_lane, "SyncSender", Answering)

    # `invalid` uses up none of a limit, so it may only say that nothing left.
    answering(posting)
    assert sent(event()).finished() == [(HANDLE, "callback", "{}")]
    if posting == "slack_message":
        answering("slack_lookup")
        assert sent(event()).finished() == [(HANDLE, "invalid", "{}")]


def test_a_disabled_channel_or_missing_credential_sends_nothing(providers) -> None:
    requests, _ = providers
    database = Database({"handle": HANDLE}, [email_release()])
    deliver(database, enabled=("slack",))
    assert database.finished() == [(HANDLE, "channel_disabled", "{}")]
    database = Database({"handle": HANDLE}, [release()])
    deliver(database, credentials={"NOTIFY__EMAIL__API_KEY": TOKEN})
    assert database.finished() == [(HANDLE, "invalid", "{}")]
    assert requests == []


def test_no_secret_reaches_a_log_a_result_or_an_error(
    providers, caplog: pytest.LogCaptureFixture, capsys: pytest.CaptureFixture[str]
) -> None:
    _, responses = providers
    caplog.set_level(logging.DEBUG)
    reflected = json.dumps({"ok": False, "error": TOKEN}).encode()
    responses["/api/users.lookupByEmail"] = reflected
    first = sent(release())
    responses["/api/users.lookupByEmail"] = b'{"ok":true,"user":{"id":"U12345"}}'
    responses["/api/chat.postMessage"] = reflected
    second = sent(release())
    third = sent(email_release(payload={"subject": TOKEN}))
    assert [database.finished()[0][1] for database in (first, second, third)] == [
        "callback",
        "callback",
        "invalid",
    ]
    errors = []
    for take in ({"handle": TOKEN}, {"handle": HANDLE, "extra": TOKEN}, TOKEN):
        with pytest.raises(ValueError) as error:
            deliver(Database(take))
        errors.append(str(error.value) + repr(error.value))
    output = capsys.readouterr()
    for database in (first, second, third):
        assert TOKEN not in repr(database.statements)
    assert TOKEN not in caplog.text + output.out + output.err + "".join(errors)


def test_without_an_alert_message_the_legacy_path_runs_as_before(providers) -> None:
    requests, _ = providers
    item = {"withheld": True, "link": "/catalog/metrics/shop/sales"}
    database = Database(
        None,
        legacy_take={"batch_id": LEGACY_HANDLE, "count": 1},
        legacy_release={
            "channel": "email",
            "email": "person@example.com",
            "items": [item],
            "count": 1,
        },
    )
    assert deliver(database) is True
    assert database.functions() == [
        "alert_message_take",
        "notification_delivery_take",
        "notification_delivery_release",
        "notification_delivery_finish",
    ]
    assert database.finished() == [(LEGACY_HANDLE, "ok")]
    expected, markup = message([item], BASE, total=1, ui=default_ui(None))
    ((path, raw),) = requests
    assert path == "/emails"
    assert json.loads(raw) == {
        "from": "alerts@example.com",
        "to": ["person@example.com"],
        "subject": "Metrics Book notifications",
        "text": expected,
        "html": markup,
    }
    idle = Database(None)
    assert deliver(idle) is False
    assert idle.functions() == ["alert_message_take", "notification_delivery_take"]


def test_a_batch_with_nothing_left_ends_at_once(
    providers, clock: SimpleNamespace
) -> None:
    requests, _ = providers
    database = Database(
        None,
        legacy_take={"batch_id": LEGACY_HANDLE, "count": 1},
        legacy_release={"send": False},
    )
    assert deliver(database) is True
    assert clock.sleeps == 0
    assert requests == []
    # The database ended what it refused, and there is nothing more to finish.
    assert database.finished() == []


def test_either_queue_can_go_first_and_one_child_sends_one_thing(providers) -> None:
    def both() -> Database:
        return Database(
            {"handle": HANDLE},
            [release()],
            legacy_take={"batch_id": LEGACY_HANDLE, "count": 1},
            legacy_release={
                "channel": "email",
                "email": "person@example.com",
                "items": [{"withheld": True, "link": METRIC_STORED}],
                "count": 1,
            },
        )

    database = both()
    assert deliver(database, messages_first=False) is True
    assert all(each.startswith("notification_") for each in database.functions())
    database = both()
    assert deliver(database, messages_first=True) is True
    assert all(each.startswith("alert_message_") for each in database.functions())
    waiting = Database({"handle": HANDLE}, [release()])
    assert deliver(waiting, messages_first=False) is True
    assert waiting.functions()[:2] == [
        "notification_delivery_take",
        "alert_message_take",
    ]


def test_a_withheld_message_links_to_the_metric_only(providers) -> None:
    requests, _ = providers
    sent(email_release(outcome="withheld", payload=None, link=None))
    body = json.loads(requests[0][1])
    assert body["text"] == (
        f"open Metrics Book to see it\n{BASE}/catalog/metrics/shop/sales"
    )
    assert "/settings/alerts" not in body["html"]


def test_a_message_too_large_for_the_sender_spends_no_lookup(providers) -> None:
    requests, _ = providers
    # Each euro sign is six bytes once JSON escapes it: far over 32 KiB.
    wide = {"type": "section", "fields": [text("\u20ac" * 300)] * 10}
    database = sent(release(payload={"message": [wide] * 8, "reply": None}))
    assert requests == []
    assert database.finished() == [(HANDLE, "too_large", "{}")]


HOSTILE_RULE = 'Sales down & #1 100% | <b> "q" + \u00c6r\u00f8 \u4e00'


def stored(rule: str, period: str = PERIOD) -> str:
    """The stored form as the database writes it."""
    return f"/settings/alerts?alert={quote(rule, safe='')}&period={period}"


@pytest.mark.parametrize(
    "stored_link",
    [
        stored(HOSTILE_RULE),
        # Another encoding of the same name: the lane encodes it again itself.
        '/settings/alerts?alert=Sales%20down%20%26%20%231%20100%25%20|%20<b>%20"q"'
        "%20%2b%20%c3%86r%C3%B8%20\u4e00&period=" + PERIOD,
    ],
)
def test_a_rule_name_is_encoded_and_cannot_leave_its_value(
    providers, stored_link: str
) -> None:
    requests, _ = providers
    sent(release(link=stored_link))
    sent(email_release(link=stored_link))
    expected = (
        BASE
        + "/settings/alerts?alert="
        + quote(HOSTILE_RULE, safe="")
        + f"&period={PERIOD}"
    )
    query = parse_qs(urlsplit(expected).query, strict_parsing=True)
    assert query == {"alert": [HOSTILE_RULE], "period": [PERIOD]}
    assert not set('<>| "#') & set(expected)
    blocks = json.loads(requests[1][1])["blocks"]
    assert blocks[-1] == link_block(expected, "Open the alert")
    markup = blocks[-1]["text"]["text"]
    assert markup.count("<") == markup.count(">") == markup.count("|") == 1
    email = json.loads(requests[2][1])
    assert email["text"].endswith("\n\n" + expected)
    assert email["html"].endswith(f"<p>{html.escape(expected)}</p>")


def test_the_longest_rule_name_still_links_to_the_alert() -> None:
    link = alert_link(default_ui(None), stored("x" * 200), BASE)
    assert link == BASE + stored("x" * 200)


@pytest.mark.parametrize(
    "stored_link",
    [
        stored("Sales\ndown"),
        stored("Sales\rdown"),
        stored("Sales\x00down"),
        stored("Sales\x7fdown"),
        stored("Sales\u2028down"),
        stored("x" * 201),
        stored(""),
        stored("sales_down", "2026-1-01"),
        stored("sales_down", "2026-12-01x"),
        stored("sales_down", ""),
        "/settings/alerts?alert=%FF&period=" + PERIOD,
        "/settings/alerts?alert=a&b&period=" + PERIOD,
        "/settings/alerts?alert=a&period=2026-12-01&next=1",
        "/settings/alerts?period=2026-12-01&alert=a",
        "/settings/alerts?alert=a b&period=" + PERIOD,
        "/settings/alerts/?alert=a&period=" + PERIOD,
        "https://evil.example" + stored("sales_down"),
        "//evil.example" + stored("sales_down"),
        METRIC_STORED,
        "",
        None,
        7,
    ],
)
def test_a_malformed_alert_link_falls_back_to_the_metric(
    providers, stored_link: object
) -> None:
    requests, _ = providers
    database = sent(release(link=stored_link))
    assert database.finished()[0][1] == "ok"
    assert json.loads(requests[1][1])["blocks"] == [*MESSAGE, METRIC_BLOCK]


def test_the_metric_link_is_used_while_the_alerts_screen_is_not_served(
    providers,
) -> None:
    requests, _ = providers
    sent(release(), ui=default_ui({"sections": {"off": ["settings"]}}))
    template = "https://bi.example.com/metrics/{dataset}/{name}"
    closed = default_ui({"enabled": False, "links": {"metric": template}})
    sent(release(), ui=closed)
    sent(release(outcome="withheld", payload=None), ui=closed)
    sent(release(), ui=default_ui({"enabled": False}))
    assert json.loads(requests[1][1])["blocks"] == [*MESSAGE, METRIC_BLOCK]
    elsewhere = "https://bi.example.com/metrics/shop/sales"
    assert json.loads(requests[3][1])["blocks"] == [
        *MESSAGE,
        link_block(elsewhere, "Open the metric"),
    ]
    line = "The details are not included in this message; open the link to see them."
    assert json.loads(requests[5][1])["blocks"] == [
        {"type": "section", "text": text(line)},
        link_block(elsewhere, "Open the metric"),
    ]
    # No screen and no template: the message goes without a link.
    assert json.loads(requests[7][1])["blocks"] == MESSAGE


def test_an_unsafe_alert_link_falls_back_to_the_metric(
    providers, monkeypatch: pytest.MonkeyPatch
) -> None:
    requests, _ = providers
    monkeypatch.setattr(
        notify_lane, "alert_link", lambda *_: BASE + "/settings/alerts?alert=a|b"
    )
    sent(release())
    assert json.loads(requests[1][1])["blocks"] == [*MESSAGE, METRIC_BLOCK]


def test_a_legacy_item_never_takes_the_alert_form() -> None:
    item = {"withheld": True, "link": STORED}
    with pytest.raises(ValueError, match="notification_link"):
        message([item], BASE, total=1, ui=default_ui(None))
    unchanged, _ = message(
        [{"withheld": True, "link": METRIC_STORED}], BASE, total=1, ui=None
    )
    assert unchanged == f"open Metrics Book to see it\n{METRIC_LINK}"
