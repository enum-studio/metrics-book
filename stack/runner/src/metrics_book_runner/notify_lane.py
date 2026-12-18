"""Send one claimed notification batch through the isolated guarded sender."""

import asyncio
import html
import json
import re
import time
from collections.abc import Mapping, Sequence
from typing import Any
from urllib.parse import quote, urlencode, urlsplit

import psycopg

from metrics_book.project.notification_operations import NOTIFICATION_OPERATIONS
from metrics_book.project.ui import (
    LINK_KINDS,
    default_ui,
    template_parts,
    template_problem,
)
from metrics_book.project.value_names import ValueNames, value_name
from metrics_book_runner.sync_sender import SyncSender

# The strict pattern of every key the lane links to, by kind and placeholder.
# The database stores only these forms (notification.link's check), and an
# absolute link must render a declared template from keys of the same shape.
KEYS: dict[str, dict[str, str]] = {
    "metric": {"dataset": "[A-Za-z0-9_]+", "name": "[A-Za-z0-9_]+"},
    "question": {"id": "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"},
}
SCREENS = {
    "metric": "/catalog/metrics/{dataset}/{name}",
    "question": "/questions/{id}",
}
QUESTION_LINK = re.compile(r"/questions/(?P<id>" + KEYS["question"]["id"] + ")")
METRIC_LINK = re.compile(
    r"/catalog/metrics/(?P<dataset>[A-Za-z0-9_]+)/(?P<name>[A-Za-z0-9_]+)"
)
QUESTION_HEADLINES = {
    "asked": "Asked about {resource}: {title}",
    "answered": "Answered: {title}",
    "verified": "Verified: {title}",
}


def slack_escape(value: str) -> str:
    """Slack reads `&`, `<` and `>` as markup; escaped, a title cannot link."""
    return value.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


Target = tuple[str, dict[str, str]]


def _served(ui: Mapping[str, Any], section: str) -> bool:
    return ui["enabled"] is True and section not in ui["sections"]["off"]


def _template(ui: Mapping[str, Any], kind: str) -> list[tuple[str, str | None]]:
    """The declared template of a kind as literal and placeholder parts, or
    none when it is null, absent or not what mb check admits (one definition,
    `template_problem` in metrics_book.project.ui)."""
    template = ui["links"].get(kind)
    if not isinstance(template, str) or template_problem(kind, template):
        return []
    return template_parts(template)


def _declared(ui: Mapping[str, Any], link: str, kinds: Sequence[str]) -> Target | None:
    """The kind and key whose declared template renders exactly this link."""
    for kind in kinds:
        parts = _template(ui, kind)
        pattern, seen = "", set[str]()
        for literal, name in parts:
            pattern += re.escape(literal)
            if name is not None:
                pattern += (
                    f"(?P={name})"
                    if name in seen
                    else f"(?P<{name}>{KEYS[kind][name]})"
                )
                seen.add(name)
        if parts and (match := re.fullmatch(pattern, link)):
            return kind, match.groupdict()
    return None


def _target(ui: Mapping[str, Any], link: str, question: bool) -> Target | None:
    """The resource a link names. A relative link is one of the stored forms
    or the item is refused; an absolute one must be a declared template's
    rendering, or the item goes without a link."""
    if link == "/inbox" and not question:
        return "inbox", {}
    for kind, pattern in (("question", QUESTION_LINK), ("metric", METRIC_LINK)):
        if (match := pattern.fullmatch(link)) and (kind == "question" or not question):
            return kind, match.groupdict()
    if link.startswith("https://"):
        return _declared(ui, link, ("question",) if question else tuple(KEYS))
    raise ValueError("notification_link")


def resolve_link(ui: Mapping[str, Any], target: Target, base_url: str) -> str | None:
    """Our screen while its section is served, the declared template while
    it is off, and no link otherwise. Every key is rechecked and encoded."""
    kind, key = target
    if kind == "inbox":
        return base_url.rstrip("/") + "/inbox" if _served(ui, "inbox") else None
    if set(key) != set(KEYS[kind]) or not all(
        re.fullmatch(KEYS[kind][name], value) for name, value in key.items()
    ):
        raise ValueError("notification_link")
    values = {name: quote(value, safe="") for name, value in key.items()}
    if _served(ui, LINK_KINDS[kind][1]):
        return base_url.rstrip("/") + SCREENS[kind].format(**values)
    parts = _template(ui, kind)
    if not parts:
        return None
    return "".join(
        literal + ("" if name is None else values[name]) for literal, name in parts
    )


def _group(group: object, names: ValueNames) -> str:
    """An alert's group with each value as a person reads it on a page."""
    shown = (
        {
            field: value_name(
                json.dumps(value) if isinstance(value, bool) else value, field, names
            )
            if isinstance(value, str | bool)
            else value
            for field, value in group.items()
        }
        if isinstance(group, dict)
        else group
    )
    return json.dumps(shown, ensure_ascii=False)


def message(
    items: Sequence[Mapping[str, object]],
    base_url: str,
    *,
    total: int | None = None,
    slack: bool = False,
    ui: Mapping[str, Any] | None = None,
    value_names: ValueNames | None = None,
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
    served = default_ui(ui)
    count = len(items) if total is None else total
    parts: list[str] = []
    for item in items:
        question = item.get("kind") == "question"
        # A withheld question event carries its link without its kind.
        target = _target(served, str(item["link"]), question)
        link = None if target is None else resolve_link(served, target, base_url)
        if item["withheld"] is True:
            # Our own screen is named; a project's own frontend is not.
            ours = link is not None and link.startswith(base_url.rstrip("/") + "/")
            lines = [
                "open Metrics Book to see it"
                if ours
                else "The details are not included in this message; open the "
                "link to see them."
                if link
                else "The details are not included in this message."
            ]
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
                f"Group: {cell(_group(item['group'], value_names or {}))}",
            ]
        if link:
            # A declared template is one URL (mb check); escaped all the same.
            lines.append(cell(link))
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
    ui: Mapping[str, Any] | None = None,
    value_names: ValueNames | None = None,
) -> str:
    text, markup = message(
        items,
        public_base_url,
        total=total,
        slack=channel == "slack",
        ui=ui,
        value_names=value_names,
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
    ui: Mapping[str, Any],
    value_names: ValueNames | None = None,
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
                            ui=ui,
                            value_names=value_names,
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
