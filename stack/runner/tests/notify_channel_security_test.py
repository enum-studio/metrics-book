"""The lane sends a Slack channel's message to the channel stack.yml lists, and
nowhere else.

The database is a fake, the provider the local receiver behind the real guarded
sender, as in notify_message_security_test.
"""

import copy
import json
from types import SimpleNamespace
from typing import Any

import pytest
from notify_delivery_security_test import receiver  # noqa: F401
from notify_message_security_test import (
    HANDLE,
    LINK_BLOCK,
    MESSAGE,
    METRIC_BLOCK,
    METRIC_STORED,
    REPLY,
    SLACK_CONSTANTS,
    SLACK_TS,
    STORED,
    TOKEN,
    Database,
    clock,  # noqa: F401
    deliver,
    last_block,
)

from metrics_book_runner import notify_lane
from metrics_book_runner.notify_lane import FALLBACK_CHANGED, FALLBACK_FIRED
from metrics_book_runner.sync_sender import SendResult

CHANNEL = "C0123ABCD"
CHANNELS = {"leadership": CHANNEL, "other": "C0999WXYZ"}
NAMED = {"sales_down": ("leadership", "dm")}
THREAD = {"channel": CHANNEL, "ts": SLACK_TS}
INFO, POST = "/api/conversations.info", "/api/chat.postMessage"


def about(**changes: object) -> bytes:
    """Slack's answer about a channel the app is in, or with one fact changed."""
    channel: dict[str, object] = {
        "id": CHANNEL,
        "name": "renamed-since",
        "is_member": True,
        "is_archived": False,
        "is_ext_shared": False,
        "is_private": True,
        "is_im": False,
        "is_mpim": False,
    }
    kept = {k: v for k, v in (channel | changes).items() if v is not None}
    return json.dumps({"ok": True, "channel": kept}).encode()


def refusal(error: str) -> bytes:
    return json.dumps({"ok": False, "error": error}).encode()


class ChannelDatabase(Database):
    """The channel queue, with nothing in the queues for people."""

    def __init__(self, release: object, take: object = None) -> None:
        super().__init__(None)
        self.channel_take = {"handle": HANDLE} if take is None else take
        self.channel_releases = [None, release]

    def execute(self, sql: str, parameters: tuple[object, ...] = ()) -> Any:
        if "alert_channel_" not in sql:
            return super().execute(sql, parameters)
        self.statements.append((sql, parameters))
        answer: object = None
        if "alert_channel_take" in sql:
            answer = self.channel_take
        elif "alert_channel_release" in sql:
            assert parameters == (HANDLE,)
            answer = self.channel_releases.pop(0) if self.channel_releases else None
        return SimpleNamespace(fetchone=lambda: (answer,))


def release(**changes: object) -> dict[str, object]:
    answer: dict[str, object] = {
        "send": True,
        "channel_name": "leadership",
        "rule": "sales_down",
        "kind": "fired",
        "payload": {"message": copy.deepcopy(MESSAGE), "reply": None},
        "link": STORED,
        "metric_link": METRIC_STORED,
        "slack_thread": None,
    }
    return answer | changes


def reply(**changes: object) -> dict[str, object]:
    return (
        release(
            kind="changed",
            payload={"message": None, "reply": copy.deepcopy(REPLY)},
            slack_thread=dict(THREAD),
        )
        | changes
    )


def sent(one: object, **changes: Any) -> ChannelDatabase:
    database = ChannelDatabase(one)
    listed = {"slack_channels": CHANNELS, "alert_channels": NAMED}
    assert deliver(database, **(listed | changes)) is True
    return database


@pytest.fixture
def slack(receiver):  # noqa: F811
    requests, responses = receiver
    responses[INFO] = about()
    responses[POST] = json.dumps({"ok": True, **THREAD}).encode()
    return requests, responses


def test_a_message_goes_to_the_listed_channel_after_one_question(slack) -> None:
    requests, _ = slack
    database = sent(release())
    assert [path for path, _ in requests] == [INFO, POST]
    assert requests[0][1] == f"channel={CHANNEL}".encode()
    # The api's blocks unchanged, then the one link the core adds.
    assert json.loads(requests[1][1]) == {
        "channel": CHANNEL,
        "text": FALLBACK_FIRED,
        "blocks": [*MESSAGE, LINK_BLOCK],
        **SLACK_CONSTANTS,
    }
    ((handle, reason, reference),) = database.finished()
    assert (handle, reason, json.loads(str(reference))) == (HANDLE, "ok", THREAD)
    assert database.functions() == [
        "alert_channel_take",
        "alert_channel_release",
        "alert_channel_release",
        "alert_channel_finish",
    ]


def test_a_reply_stays_in_the_stored_thread_of_the_listed_channel(slack) -> None:
    requests, _ = slack
    database = sent(reply())
    assert json.loads(requests[1][1]) == {
        "channel": CHANNEL,
        "thread_ts": SLACK_TS,
        "text": FALLBACK_CHANGED,
        "blocks": REPLY,
        **SLACK_CONSTANTS,
    }
    assert database.finished() == [(HANDLE, "ok", "{}")]


def test_the_last_message_a_limit_allows_says_so_in_the_channel(slack) -> None:
    requests, _ = slack
    for one in (release(), reply()):
        sent(copy.deepcopy(one))
        without = json.loads(requests[-1][1])
        database = ChannelDatabase(one, {"handle": HANDLE, "last": "week"})
        listed = {"slack_channels": CHANNELS, "alert_channels": NAMED}
        assert deliver(database, **listed) is True
        body = json.loads(requests[-1][1])
        assert body.pop("blocks") == [
            *without.pop("blocks"),
            last_block("week", "channel"),
        ]
        # The channel sees it also when it is a reply in an older thread.
        assert body.pop("reply_broadcast", False) is (one["kind"] == "changed")
        assert body == without


def test_a_thread_of_another_channel_gets_no_reply(slack) -> None:
    requests, _ = slack
    database = sent(reply(slack_thread=THREAD | {"channel": "C0999WXYZ"}))
    assert database.finished() == [(HANDLE, "slack_channel_changed", "{}")]
    for thread in (None, {"channel": CHANNEL}, THREAD | {"ts": "1"}, THREAD | {"x": 1}):
        assert sent(reply(slack_thread=thread)).finished() == [
            (HANDLE, "invalid", "{}")
        ]
    assert requests == []


@pytest.mark.parametrize(
    ("one", "changes", "reason"),
    [
        (release(channel_name="sales"), {}, "slack_channel_unlisted"),
        # Only stack.yml gives an id: the database cannot name one.
        (release(channel_name=CHANNEL), {}, "slack_channel_unlisted"),
        (release(channel_name=None), {}, "slack_channel_unlisted"),
        (
            release(),
            {"slack_channels": {"leadership": "D0123ABCD"}},
            "slack_channel_unlisted",
        ),
        # Listed, but not in the alert's own file.
        (release(channel_name="other"), {}, "slack_channel_unlisted"),
        (release(rule="costs"), {}, "slack_channel_unlisted"),
        (release(rule=None), {}, "slack_channel_unlisted"),
        (release(), {"alert_channels": {}}, "slack_channel_unlisted"),
        (release(), {"enabled": ("email",)}, "channel_disabled"),
        (release(), {"credentials": {}}, "invalid"),
        (release(kind="withheld"), {}, "invalid"),
        (
            release(payload={"message": [{"type": "actions"}], "reply": None}),
            {},
            "invalid",
        ),
    ],
)
def test_what_the_project_does_not_allow_asks_slack_nothing(
    slack, one: dict[str, object], changes: dict[str, Any], reason: str
) -> None:
    requests, _ = slack
    assert sent(one, **changes).finished() == [(HANDLE, reason, "{}")]
    assert requests == []


@pytest.mark.parametrize(
    ("answer", "reason"),
    [
        (about(is_member=False), "slack_channel_not_member"),
        (about(is_member=None), "slack_channel_not_member"),
        (about(is_archived=True), "slack_channel_archived"),
        (about(is_archived=None), "slack_channel_archived"),
        (about(is_ext_shared=True), "slack_channel_shared"),
        (about(is_ext_shared=None), "slack_channel_shared"),
        (about(is_pending_ext_shared=True), "slack_channel_shared"),
        (about(is_im=True), "slack_channel_missing"),
        (about(is_mpim=True), "slack_channel_missing"),
        (about(is_mpim=None), "slack_channel_missing"),
        (about(id="C0999WXYZ"), "slack_channel_unchecked"),
        (refusal("channel_not_found"), "slack_channel_missing"),
        (refusal("missing_scope"), "slack_rights_missing"),
        (refusal("token_revoked"), "slack_token_refused"),
        (refusal("ratelimited"), "slack_channel_unchecked"),
        (refusal("internal_error"), "slack_channel_unchecked"),
        (refusal(TOKEN), "slack_channel_unchecked"),
        (b"not json", "slack_channel_unchecked"),
        (b'{"ok":true}', "slack_channel_unchecked"),
        (b"[]", "slack_channel_unchecked"),
    ],
)
def test_nothing_is_sent_unless_slack_says_the_channel_can_take_it(
    slack, answer: bytes, reason: str
) -> None:
    requests, responses = slack
    responses[INFO] = answer
    database = sent(release())
    assert database.finished() == [(HANDLE, reason, "{}")]
    assert [path for path, _ in requests] == [INFO]
    assert TOKEN not in repr(database.statements)


@pytest.mark.parametrize(
    ("answer", "reason"),
    [
        (refusal("not_in_channel"), "slack_channel_not_member"),
        (refusal("is_archived"), "slack_channel_archived"),
        (refusal("invalid_auth"), "slack_token_refused"),
        (refusal("ratelimited"), "slack_busy"),
        (refusal(TOKEN), "slack_refused"),
        # Slack's own failures can follow a message that was posted.
        (refusal("internal_error"), "callback"),
        (refusal("fatal_error"), "callback"),
        (b'{"ok":"yes"}', "callback"),
        (b"", "callback"),
    ],
)
def test_a_failed_post_says_why_and_is_posted_once(
    slack, answer: bytes, reason: str
) -> None:
    requests, responses = slack
    responses[POST] = answer
    database = sent(release())
    assert database.finished() == [(HANDLE, reason, "{}")]
    assert [path for path, _ in requests] == [INFO, POST]
    assert TOKEN not in repr(database.statements)


@pytest.mark.parametrize(
    "answer",
    [
        {"channel": "C0999WXYZ", "ts": SLACK_TS},
        {"channel": CHANNEL, "ts": "now"},
        {"channel": CHANNEL},
    ],
)
def test_a_reference_is_kept_only_for_this_channel(
    slack, answer: dict[str, object]
) -> None:
    _, responses = slack
    responses[POST] = json.dumps({"ok": True, **answer}).encode()
    assert sent(release()).finished() == [(HANDLE, "ok", "{}")]


@pytest.mark.parametrize(
    ("result", "reason"),
    [
        # Slack posts nothing when it limits the rate, and no address means no send:
        # the database lets both go again.
        (SendResult("http", 429, 1, 1, 1), "slack_busy"),
        (SendResult("address", None, 1, 0, 1), "address"),
        (SendResult("http", 500, 1, 1, 1), "http"),
        # An answer the sender could not take, after the message had left.
        (SendResult("invalid", 200, 1, 1, 1), "callback"),
    ],
)
def test_only_an_answer_that_posted_nothing_counts_as_a_refusal(
    slack, monkeypatch: pytest.MonkeyPatch, result: SendResult, reason: str
) -> None:
    real = notify_lane.SyncSender

    class Answering(real):  # type: ignore[misc, valid-type]
        async def send(self, *args: Any, **kwargs: Any) -> SendResult:
            if self._descriptor.name == "slack_message":
                return result
            return await super().send(*args, **kwargs)

    monkeypatch.setattr(notify_lane, "SyncSender", Answering)
    assert sent(release()).finished() == [(HANDLE, reason, "{}")]


def test_a_refused_or_unreviewed_release_sends_nothing(slack) -> None:
    requests, _ = slack
    assert sent({"send": False}).finished() == []
    assert sent(None).finished() == [(HANDLE, "sender_failed", "{}")]
    with pytest.raises(ValueError, match=r"^alert_channel_take$"):
        deliver(
            ChannelDatabase(release(), take={"handle": TOKEN}), slack_channels=CHANNELS
        )
    assert requests == []


def test_a_project_without_channels_never_asks_for_one(slack) -> None:
    database = ChannelDatabase(release())
    assert deliver(database, slack_channels={}) is False
    assert database.functions() == ["alert_message_take", "notification_delivery_take"]


def test_the_link_is_the_cores_own_or_nothing_is_sent(slack) -> None:
    requests, _ = slack
    sent(release(link="https://evil.example/x"))
    assert json.loads(requests[1][1])["blocks"] == [*MESSAGE, METRIC_BLOCK]
    requests.clear()
    refused = sent(release(link="https://evil.example/x", metric_link="//evil.example"))
    assert requests == []
    assert refused.finished() == [(HANDLE, "invalid", "{}")]
