"""Send one claimed notification batch through the isolated guarded sender."""

import asyncio
import html
import json
import re
import time
from collections.abc import Mapping, Sequence
from urllib.parse import urlencode, urlsplit

import psycopg

from metrics_book.project.notification_operations import NOTIFICATION_OPERATIONS
from metrics_book_runner.sync_sender import SyncSender

QUESTION_LINK = re.compile(
    r"/questions/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
)
QUESTION_HEADLINES = {
    "asked": "Asked about {resource}: {title}",
    "answered": "Answered: {title}",
    "verified": "Verified: {title}",
}


def slack_escape(value: str) -> str:
    """Slack reads `&`, `<` and `>` as markup; escaped, a title cannot link."""
    return value.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def message(
    items: Sequence[Mapping[str, object]],
    base_url: str,
    *,
    total: int | None = None,
    slack: bool = False,
) -> tuple[str, str]:
    def cell(value: object) -> str:
        return slack_escape(str(value)) if slack else str(value)

    origin = urlsplit(base_url)
    if (
        origin.scheme != "https"
        or not origin.hostname
        or origin.username
        or origin.password
        or origin.query
        or origin.fragment
    ):
        raise ValueError("notification_base_url")
    count = len(items) if total is None else total
    parts: list[str] = []
    for item in items:
        link = str(item["link"])
        question = item.get("kind") == "question"
        if question and not QUESTION_LINK.fullmatch(link):
            raise ValueError("notification_link")
        # A withheld question event carries its link without its kind.
        if not (
            link == "/inbox"
            or QUESTION_LINK.fullmatch(link)
            or re.fullmatch(r"/catalog/metrics/[A-Za-z0-9_]+/[A-Za-z0-9_]+", link)
        ):
            raise ValueError("notification_link")
        if item["withheld"] is True:
            lines = ["open Metrics Book to see it"]
        elif question:
            # The title, the resource's label and the route only: the body of a
            # question or an answer never leaves through a provider.
            lines = [
                QUESTION_HEADLINES[str(item["event"])].format(
                    resource=cell(item["resource"]), title=cell(item["title"])
                ),
                f"Sent to {cell(item['routed_to'])}",
            ]
        else:
            lines = [
                f"{cell(item['rule'])} ({cell(item['severity'])})",
                f"{cell(item['metric'])} | {cell(item['period'])}",
                f"Value: {cell(item['value'])}",
                f"Change: {cell(item['change'])}",
                f"Group: {cell(json.dumps(item['group'], ensure_ascii=False))}",
            ]
        lines.append(base_url.rstrip("/") + link)
        part = "\n".join(lines)
        # Bound provider payloads even when a reviewed item has a long value.
        if len("\n\n".join([*parts, part]).encode()) > 2000:
            break
        parts.append(part)
    if count > len(parts):
        remaining = count - len(parts)
        noun = "notification" if remaining == 1 else "notifications"
        qualifier = " more" if parts else ""
        parts.append(f"{remaining}{qualifier} {noun} in this digest.")
    text = "\n\n".join(parts)
    return text, "<p>" + html.escape(text).replace("\n", "<br>") + "</p>"


async def send_notification(
    channel: str,
    address: str,
    items: Sequence[Mapping[str, object]],
    *,
    credentials: Mapping[str, str],
    email_from: str,
    public_base_url: str,
    key: str,
    total: int | None = None,
) -> str:
    text, markup = message(
        items, public_base_url, total=total, slack=channel == "slack"
    )
    email, lookup, post = NOTIFICATION_OPERATIONS
    descriptor = email if channel == "email" else lookup
    token = credentials.get(descriptor.secret_name)
    if not token:
        return "invalid"
    credential = "Bearer " + token
    if channel == "email":
        body = json.dumps(
            {
                "from": email_from,
                "to": [address],
                "subject": "Metrics Book notifications",
                "text": text,
                "html": markup,
            }
        ).encode()
        result = await SyncSender(email, email.origin).send(key, body, credential)
        return result.reason
    if channel != "slack":
        return "invalid"
    user_ids: list[str] = []
    missing: list[bool] = []

    def lookup_answer(body: bytes) -> None:
        parsed = json.loads(body)
        if not isinstance(parsed, dict):
            raise ValueError("slack_response")
        if parsed.get("ok") is False and parsed.get("error") == "users_not_found":
            missing.append(True)
            return
        user = parsed.get("user")
        if parsed.get("ok") is not True or not isinstance(user, dict):
            raise ValueError("slack_response")
        identifier = user.get("id")
        if not isinstance(identifier, str) or not re.fullmatch(
            r"[UW][A-Z0-9]{2,63}", identifier
        ):
            raise ValueError("slack_response")
        user_ids.append(identifier)

    result = await SyncSender(lookup, lookup.origin).send(
        key,
        urlencode({"email": address}).encode(),
        credential,
        acknowledge=lookup_answer,
    )
    if result.reason != "ok":
        return result.reason
    if missing:
        return "slack_user_not_found"
    if len(user_ids) != 1:
        return "provider_refused"

    def post_answer(body: bytes) -> None:
        parsed = json.loads(body)
        if not isinstance(parsed, dict) or parsed.get("ok") is not True:
            raise ValueError("slack_response")

    body = json.dumps(
        {
            "channel": user_ids[0],
            "text": text,
            "mrkdwn": False,
            "parse": "none",
            "unfurl_links": False,
            "unfurl_media": False,
        }
    ).encode()
    result = await SyncSender(post, post.origin).send(
        key, body, credential, acknowledge=post_answer
    )
    return result.reason


def deliver_next(
    connection: psycopg.Connection[tuple[object, ...]],
    *,
    enabled: tuple[str, ...],
    credentials: Mapping[str, str],
    email_from: str,
    public_base_url: str,
) -> bool:
    if not connection.autocommit:
        raise ValueError("notification_requires_autocommit")
    with connection.transaction():
        row = connection.execute(
            "select public.notification_delivery_take()"
        ).fetchone()
    if row is None or row[0] is None:
        return False
    batch = row[0]
    if not isinstance(batch, dict):
        raise ValueError("notification_batch")
    handle, count = batch["batch_id"], batch["count"]
    if not isinstance(handle, str) or not isinstance(count, int) or count < 1:
        raise ValueError("notification_batch")
    reason = "sender_failed"
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        result = connection.execute(
            "select public.notification_delivery_release(%s)", (handle,)
        ).fetchone()
        if result is not None and result[0] is not None:
            release = result[0]
            if not isinstance(release, dict):
                raise ValueError("notification_release")
            channel, address, items = (
                release["channel"],
                release["email"],
                release["items"],
            )
            if not isinstance(items, list):
                raise ValueError("notification_release")
            # Older databases return only the bounded items. Their original
            # claim count may include alerts muted before provider release.
            released_count = release.get("count", len(items))
            if (
                type(released_count) is not int
                or not 1 <= released_count <= count
                or len(items) > min(16, released_count)
            ):
                raise ValueError("notification_release")
            reason = "channel_disabled"
            if channel in enabled:
                try:
                    reason = asyncio.run(
                        send_notification(
                            channel,
                            address,
                            items,
                            credentials=credentials,
                            email_from=email_from,
                            public_base_url=public_base_url,
                            key=handle,
                            total=released_count,
                        )
                    )
                except (ValueError, KeyError, TypeError):
                    reason = "invalid"
            break
        time.sleep(0.2)
    connection.execute(
        "select public.notification_delivery_finish(%s,%s)", (handle, reason)
    )
    return True
