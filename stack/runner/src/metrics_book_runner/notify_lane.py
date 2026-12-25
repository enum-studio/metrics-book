"""Send one claimed notification batch through the isolated guarded sender."""

import asyncio
import html
import json
import re
import time
import unicodedata
from collections.abc import Callable, Coroutine, Mapping, Sequence
from typing import Any, Literal, NoReturn
from urllib.parse import quote, unquote, urlencode, urlsplit

import psycopg

from metrics_book.project.notification_operations import (
    NOTIFICATION_OPERATIONS,
    NotificationOperation,
)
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
HANDLE = re.compile(KEYS["question"]["id"])
QUESTION_LINK = re.compile(r"/questions/(?P<id>" + KEYS["question"]["id"] + ")")
METRIC_LINK = re.compile(
    r"/catalog/metrics/(?P<dataset>[A-Za-z0-9_]+)/(?P<name>[A-Za-z0-9_]+)"
)
# Work in an app of the project (notification.link's check): the app's name, then the
# path the api built from the reviewed file, every character of a key percent-encoded.
# No template stands in for it, since only our own shell opens an app.
WORK_LINK = re.compile(
    r"/apps/[a-z][a-z0-9_]{0,62}(?:/[A-Za-z0-9._~%-]+)*(?:\?[A-Za-z0-9._~%=&-]*)?"
)
MAX_WORK_LINK = 800
QUESTION_HEADLINES = {
    "asked": "Asked about {resource}: {title}",
    "answered": "Answered: {title}",
    "verified": "Verified: {title}",
}

# What the lane itself writes into an alert message. Everything else in a
# message is the api's rendering, checked against the whitelist below.
FALLBACK_FIRED = "An alert fired in Metrics Book."
FALLBACK_CHANGED = "An alert changed in Metrics Book."
# The end of the last message that an alert's own limit allows in a day, week or month.
# Email and Slack have a count each. A Slack channel has no timezone, so its windows are
# UTC's, and it has no inbox.
LAST_PER = {"day": "today", "week": "this week", "month": "this month"}
LAST_LINES = {
    "email": "This is the last email from this alert {when}. "
    "If it fires again, you will see it in Metrics Book.",
    "slack": "This is the last Slack message from this alert {when}. "
    "If it fires again, you will see it in Metrics Book.",
    "channel": "This is the last message from this alert in this channel {when} (UTC). "
    "If it fires again, Metrics Book shows it.",
}
LINK_LABEL = "Open the metric"
ALERT_LINK_LABEL = "Open the alert"
# The Alerts settings screen and the names of its two query parameters. The
# web app reads the same names: rename them on both sides together.
ALERT_SCREEN = "/settings/alerts"
ALERT_SECTION = "settings"
ALERT_PARAMETERS = ("alert", "period")
# The stored form of an alert link: the rule name, percent-encoded by the
# database, then the period's first day. The lane decodes, rechecks and
# encodes the name again itself.
ALERT_LINK = re.compile(
    re.escape(ALERT_SCREEN)
    + rf"\?{ALERT_PARAMETERS[0]}=(?P<alert>[^&#=?\s]{{1,2400}})"
    + rf"&{ALERT_PARAMETERS[1]}=(?P<period>[0-9]{{4}}-[0-9]{{2}}-[0-9]{{2}})"
)
ALERT_PERIOD = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
WITHHELD_SUBJECT = "Metrics Book alert"
WITHHELD_OURS = "open Metrics Book to see it"
WITHHELD_ELSEWHERE = (
    "The details are not included in this message; open the link to see them."
)
WITHHELD_NO_LINK = "The details are not included in this message."
# The forms of a provider's reference that the database stores.
SLACK_CHANNEL = re.compile(r"[DCG][A-Z0-9]{2,20}")
# A channel of the workspace, as stack.yml lists it: never a direct message.
SLACK_TEAM_CHANNEL = re.compile(r"[CG][A-Z0-9]{2,20}")
SLACK_TS = re.compile(r"[0-9]{10}\.[0-9]{6}")
SLACK_USER = re.compile(r"[UW][A-Z0-9]{2,63}")
EMAIL_ID = re.compile(r"[A-Za-z0-9-]{1,64}")
# The only tags an alert email's html may hold, each without attributes.
EMAIL_TAG = re.compile(r"</?(?:p|table|thead|tbody|tr|th|td|strong)>|<br>")
# What Slack's refusal of a channel request means here. Every other error is
# `slack_refused`; Slack's own words are never stored. The server errors at the
# end can follow a message that was posted, so they count as no answer.
SLACK_REFUSALS = {
    "channel_not_found": "slack_channel_missing",
    "not_in_channel": "slack_channel_not_member",
    "is_archived": "slack_channel_archived",
    "missing_scope": "slack_rights_missing",
    "no_permission": "slack_rights_missing",
    "not_allowed_token_type": "slack_rights_missing",
    "invalid_auth": "slack_token_refused",
    "not_authed": "slack_token_refused",
    "account_inactive": "slack_token_refused",
    "token_revoked": "slack_token_refused",
    "token_expired": "slack_token_refused",
    "ratelimited": "slack_busy",
    "rate_limited": "slack_busy",
    "fatal_error": "callback",
    "internal_error": "callback",
    "request_timeout": "callback",
    "service_unavailable": "callback",
}
# A link with any of these is left out: it could end Slack's link markup.
UNSAFE_LINK = re.compile(r"[\s<>|]")
# The guarded sender's request cap in bytes (sync_sender.py).
MAX_BODY = 32768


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


def _work_link(ui: Mapping[str, Any], link: str, base_url: str) -> str | None:
    """Our address of the piece while the apps are served, and no link otherwise."""
    path = unquote(link).split("?")[0]
    if (
        len(link) > MAX_WORK_LINK
        or not WORK_LINK.fullmatch(link)
        or any(part in {".", ".."} for part in path.split("/"))
    ):
        raise ValueError("notification_link")
    return base_url.rstrip("/") + link if _served(ui, "apps") else None


def _check_base_url(base_url: str) -> None:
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


def _operation(name: str) -> NotificationOperation:
    """A core operation by its name, so an added one shifts no meaning."""
    for operation in NOTIFICATION_OPERATIONS:
        if operation.name == name:
            return operation
    raise ValueError("notification_operation")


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


# A dot before a letter, where a mail client may read a domain: the ideographic and
# full width ones too, whatever stands before (a letter may be written in two parts).
DOMAIN_DOT = re.compile(r"[.\u3002\uff0e\uff61](?=[^\W\d_])")


def unlinked(written: str) -> str:
    """An app's words for a mail: a zero-width space after such a dot, so no client
    makes a link of `example.com`. It reads the same."""
    return DOMAIN_DOT.sub("\\g<0>\u200b", written)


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

    _check_base_url(base_url)
    served = default_ui(ui)
    count = len(items) if total is None else total
    parts: list[str] = []
    # An app writes what its work says, so it comes last and takes none of the text
    # limit from an alert or a question.
    for item in sorted(items, key=lambda each: each.get("kind") == "work"):
        question = item.get("kind") == "question"
        work = item.get("kind") == "work"
        if work:
            link = _work_link(served, str(item["link"]), base_url)
        else:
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
        elif work:
            # The app's own text, under its label in the project's file. Slack is
            # told not to link (parse none); a mail client is not asked.
            title = str(item["title"])
            lines = [cell(item["label"]), cell(title if slack else unlinked(title))]
            if item["due"] is not None:
                lines.append(f"Due {cell(item['due'])}")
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
    email, lookup, post = (
        _operation("resend_email"),
        _operation("slack_lookup"),
        _operation("slack_message"),
    )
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
    reason, user_id = await _slack_user(lookup, key, address, credential)
    if user_id is None:
        return reason

    def post_answer(body: bytes) -> None:
        parsed = json.loads(body)
        if not isinstance(parsed, dict) or parsed.get("ok") is not True:
            raise ValueError("slack_response")

    body = json.dumps(
        {
            "channel": user_id,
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


async def _slack_user(
    lookup: NotificationOperation, key: str, address: str, credential: str
) -> tuple[str, str | None]:
    """The Slack user id of a sign-in address, or the reason there is none."""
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
        if not isinstance(identifier, str) or not SLACK_USER.fullmatch(identifier):
            raise ValueError("slack_response")
        user_ids.append(identifier)

    result = await SyncSender(lookup, lookup.origin).send(
        key,
        urlencode({"email": address}).encode(),
        credential,
        acknowledge=lookup_answer,
    )
    if result.reason != "ok":
        return result.reason, None
    if missing:
        return "slack_user_not_found", None
    if len(user_ids) != 1:
        return "provider_refused", None
    return "ok", user_ids[0]


def _refuse() -> NoReturn:
    raise ValueError("notification_payload")


def _plain_text(value: object, limit: int) -> None:
    """The one text object a message may hold: plain text, never markup."""
    if (
        type(value) is not dict
        or set(value) != {"type", "text", "emoji"}
        or value["type"] != "plain_text"
        or value["emoji"] is not False
        or type(value["text"]) is not str
        or not 1 <= len(value["text"]) <= limit
    ):
        _refuse()


def _plain_texts(value: object, fewest: int, most: int) -> None:
    if type(value) is not list or not fewest <= len(value) <= most:
        _refuse()
    for each in value:
        _plain_text(each, 300)


def slack_blocks(value: object) -> list[object]:
    """Slack blocks of exactly the five allowed forms, or a refusal. Anything
    not named here is refused: another key or block type, markup, a URL, an
    image, a button, an accessory, or deeper nesting."""
    if type(value) is not list or not 1 <= len(value) <= 8:
        _refuse()
    for block in value:
        if type(block) is not dict:
            _refuse()
        kind, keys = block.get("type"), set(block)
        if kind == "header" and keys == {"type", "text"}:
            _plain_text(block["text"], 150)
        elif kind == "context" and keys == {"type", "elements"}:
            _plain_texts(block["elements"], 1, 3)
        elif kind == "section" and keys == {"type", "fields"}:
            _plain_texts(block["fields"], 2, 10)
            if len(block["fields"]) % 2:
                _refuse()
        elif kind == "section" and keys == {"type", "text"}:
            _plain_text(block["text"], 300)
        elif not (kind == "divider" and keys == {"type"}):
            _refuse()
    return value


def slack_payload(payload: object, kind: object) -> list[object]:
    """The blocks the lane sends for a Slack event: the first message of a
    `fired` event, or the thread reply of a `changed` one."""
    if type(payload) is not dict or set(payload) != {"message", "reply"}:
        _refuse()
    if kind == "fired":
        if payload["reply"] is not None:
            _refuse()
        return slack_blocks(payload["message"])
    # A later api also renders the current message on a change; this lane
    # checks it and leaves it unsent.
    if payload["message"] is not None:
        slack_blocks(payload["message"])
    return slack_blocks(payload["reply"])


def email_payload(payload: object) -> tuple[str, str, str]:
    """An alert email's subject, text and html, or a refusal."""
    if type(payload) is not dict or set(payload) != {"subject", "text", "html"}:
        _refuse()
    subject, text, markup = payload["subject"], payload["text"], payload["html"]
    if type(subject) is not str or type(text) is not str or type(markup) is not str:
        _refuse()
    if not 1 <= len(subject) <= 200 or any(
        unicodedata.category(character) in {"Cc", "Zl", "Zp"} for character in subject
    ):
        _refuse()
    if not 1 <= len(text) <= 8000 or not 1 <= len(markup) <= 12000:
        _refuse()
    rest = EMAIL_TAG.sub("", markup)
    if "<" in rest or ">" in rest:
        _refuse()
    return subject, text, markup


def _alert_name(value: str) -> str | None:
    """A rule name taken from the stored alert link, or none when it does not
    decode to 1 to 200 characters without a control or line separator."""
    try:
        name = unquote(value, errors="strict")
    except UnicodeDecodeError:
        return None
    if not 1 <= len(name) <= 200 or any(
        unicodedata.category(character) in {"Cc", "Zl", "Zp"} for character in name
    ):
        return None
    return name


def alert_link(ui: Mapping[str, Any], link: object, base_url: str) -> str | None:
    """Our Alerts settings screen for the stored alert link, while the ui and
    the section that serves it are on. None for anything else: the message
    then links to the metric instead. The name is encoded here again, so no
    character of it can end the query value or Slack's link markup."""
    if type(link) is not str or not (match := ALERT_LINK.fullmatch(link)):
        return None
    name, period = _alert_name(match["alert"]), match["period"]
    if name is None or not ALERT_PERIOD.fullmatch(period):
        return None
    if not _served(ui, ALERT_SECTION):
        return None
    alert, period_name = ALERT_PARAMETERS
    return (
        base_url.rstrip("/")
        + ALERT_SCREEN
        + f"?{alert}={quote(name, safe='')}&{period_name}={period}"
    )


def _message_link(
    ui: Mapping[str, Any], release: Mapping[str, object], base_url: str
) -> tuple[str, str] | None:
    """The link and its label: the alert while its screen is served, else
    today's link for the stored metric form. Left out when it is none or
    holds a character that could end Slack's link markup."""
    resolved = alert_link(ui, release["link"], base_url)
    if resolved is not None and not UNSAFE_LINK.search(resolved):
        return resolved, ALERT_LINK_LABEL
    metric_link = release["metric_link"]
    if type(metric_link) is not str:
        raise ValueError("notification_link")
    target = _target(ui, metric_link, False)
    resolved = None if target is None else resolve_link(ui, target, base_url)
    if resolved is None or UNSAFE_LINK.search(resolved):
        return None
    return resolved, LINK_LABEL


def _withheld_line(link: str | None, base_url: str) -> str:
    if link is None:
        return WITHHELD_NO_LINK
    # Our own screen is named; a project's own frontend is not.
    if link.startswith(base_url.rstrip("/") + "/"):
        return WITHHELD_OURS
    return WITHHELD_ELSEWHERE


def _last_line(release: Mapping[str, object], to: str) -> str | None:
    """What ends the last message its alert's limit allows there, or nothing."""
    last = release.get("last")
    return None if last is None else LAST_LINES[to].format(when=LAST_PER[str(last)])


def _last_blocks(line: str | None) -> list[object]:
    if line is None:
        return []
    return [
        {
            "type": "context",
            "elements": [{"type": "plain_text", "text": line, "emoji": False}],
        }
    ]


def _plain_section(line: str) -> dict[str, object]:
    return {
        "type": "section",
        "text": {"type": "plain_text", "text": line, "emoji": False},
    }


def _link_section(link: str, label: str) -> dict[str, object]:
    """The one `mrkdwn` object in any request: the core-built link, escaped,
    with a fixed label. Nothing from a payload or from data is placed here."""
    if label not in (LINK_LABEL, ALERT_LINK_LABEL):
        raise ValueError("notification_link")
    return {
        "type": "section",
        "text": {
            "type": "mrkdwn",
            "text": f"<{slack_escape(link)}|{label}>",
            "verbatim": True,
        },
    }


Reference = dict[str, str]
# No markup, no mention and no preview of a link, whatever a value holds.
SLACK_CONSTANTS = {
    "mrkdwn": False,
    "parse": "none",
    "unfurl_links": False,
    "unfurl_media": False,
}


async def send_message(
    release: Mapping[str, object],
    *,
    enabled: tuple[str, ...],
    credentials: Mapping[str, str],
    email_from: str,
    public_base_url: str,
    key: str,
    ui: Mapping[str, Any],
) -> tuple[str, Reference]:
    """Send what the api rendered for one alert message event, adding only
    the address, the core-built link and a fixed fallback text. Returns the
    result and the provider's reference for `alert_message_finish`."""
    channel, kind, outcome = release["channel"], release["kind"], release["outcome"]
    if channel not in ("email", "slack"):
        return "invalid", {}
    if channel not in enabled:
        return "channel_disabled", {}
    # This lane sends a first message or a new value; a withdrawal is later.
    if (kind, outcome) not in {
        ("fired", "send"),
        ("fired", "withheld"),
        ("changed", "send"),
    }:
        return "invalid", {}
    address, payload = release["email"], release["payload"]
    if type(address) is not str or not address:
        return "invalid", {}
    if outcome == "withheld" and payload is not None:
        return "invalid", {}
    _check_base_url(public_base_url)
    # A thread reply carries no link, so only a first message or an email
    # resolves one.
    linked = (
        None
        if channel == "slack" and kind == "changed"
        else _message_link(default_ui(ui), release, public_base_url)
    )
    link = None if linked is None else linked[0]
    if channel == "email":
        operation = _operation("resend_email")
    else:
        operation = _operation("slack_message")
    token = credentials.get(operation.secret_name)
    if not token:
        return "invalid", {}
    credential = "Bearer " + token
    reference: Reference = {}
    last = _last_line(release, "email" if channel == "email" else "slack")

    if channel == "email":
        if outcome == "send":
            subject, text, markup = email_payload(payload)
            if link:
                text += "\n\n" + link
                markup += "<p>" + html.escape(link) + "</p>"
        else:
            subject = WITHHELD_SUBJECT
            text = _withheld_line(link, public_base_url)
            if link:
                text += "\n" + link
            markup = "<p>" + html.escape(text).replace("\n", "<br>") + "</p>"
        if last is not None:
            text += "\n\n" + last
            markup += "<p>" + html.escape(last) + "</p>"

        def email_answer(body: bytes) -> None:
            # The reference is kept only when it fits; it never fails a send.
            try:
                parsed = json.loads(body)
            except (ValueError, RecursionError):
                return
            identifier = parsed.get("id") if isinstance(parsed, dict) else None
            if type(identifier) is str and EMAIL_ID.fullmatch(identifier):
                reference["email_id"] = identifier

        body = json.dumps(
            {
                "from": email_from,
                "to": [address],
                "subject": subject,
                "text": text,
                "html": markup,
            }
        ).encode()
        result = await SyncSender(operation, operation.origin).send(
            key, body, credential, acknowledge=email_answer
        )
        reason = _posted(result.reason)
        return reason, _kept(reference, reason, token)

    if kind == "changed":
        # A reply goes only to the reference the database stored, never to
        # one a payload names, and is not broadcast to the conversation.
        thread = release["slack_thread"]
        if type(thread) is not dict or set(thread) != {"channel", "ts", "user"}:
            return "invalid", {}
        thread_channel, thread_ts = thread["channel"], thread["ts"]
        thread_user = thread["user"]
        if (
            type(thread_channel) is not str
            or not SLACK_CHANNEL.fullmatch(thread_channel)
            or type(thread_ts) is not str
            or not SLACK_TS.fullmatch(thread_ts)
            or type(thread_user) is not str
            or not SLACK_USER.fullmatch(thread_user)
        ):
            return "invalid", {}
        message = {
            "channel": thread_channel,
            "thread_ts": thread_ts,
            "text": FALLBACK_CHANGED,
            "blocks": [*slack_payload(payload, kind), *_last_blocks(last)],
            **SLACK_CONSTANTS,
        }
        # The address can find another Slack account by now, such as after it
        # was given to someone else. The earlier account then gets nothing.
        reason, user_id = await _slack_user(
            _operation("slack_lookup"), key, address, credential
        )
        if user_id is None:
            return reason, {}
        if user_id != thread_user:
            return "slack_user_changed", {}
    else:
        blocks = (
            slack_payload(payload, kind)
            if outcome == "send"
            else [_plain_section(_withheld_line(link, public_base_url))]
        )
        if linked is not None:
            blocks = [*blocks, _link_section(*linked)]
        blocks = [*blocks, *_last_blocks(last)]
        # The sender refuses a body over its cap; measured here with the
        # longest user id, so no lookup is spent on a message never sent.
        widest = {
            "channel": "U" + "0" * 63,
            "text": FALLBACK_FIRED,
            "blocks": blocks,
            **SLACK_CONSTANTS,
        }
        if len(json.dumps(widest).encode()) > MAX_BODY:
            return "too_large", {}
        reason, user_id = await _slack_user(
            _operation("slack_lookup"), key, address, credential
        )
        if user_id is None:
            return reason, {}
        message = {
            "channel": user_id,
            "text": FALLBACK_FIRED,
            "blocks": blocks,
            **SLACK_CONSTANTS,
        }

    def post_answer(body: bytes) -> None:
        parsed = json.loads(body)
        if not isinstance(parsed, dict) or parsed.get("ok") is not True:
            raise ValueError("slack_response")
        if kind != "fired":
            return
        posted, ts = parsed.get("channel"), parsed.get("ts")
        if (
            type(posted) is str
            and SLACK_CHANNEL.fullmatch(posted)
            and type(ts) is str
            and SLACK_TS.fullmatch(ts)
        ):
            reference.update(channel=posted, ts=ts, user=user_id)

    result = await SyncSender(operation, operation.origin).send(
        key, json.dumps(message).encode(), credential, acknowledge=post_answer
    )
    reason = _posted(result.reason)
    return reason, _kept(reference, reason, token)


async def send_channel_message(
    release: Mapping[str, object],
    *,
    channels: Mapping[str, str],
    named: Mapping[str, Sequence[str]],
    enabled: tuple[str, ...],
    credentials: Mapping[str, str],
    public_base_url: str,
    key: str,
    ui: Mapping[str, Any],
) -> tuple[str, Reference]:
    """Send what the api rendered for one Slack channel. The database names the
    channel as the project does; only `stack.yml` gives its Slack id, and the
    alert's own file must still name it, so no stored value can point a number
    at another channel. Slack is asked about the channel first, once, and
    nothing is sent unless the app is in it, it is open, and no other
    organisation shares it."""
    kind, name, payload = release["kind"], release["channel_name"], release["payload"]
    if kind not in ("fired", "changed"):
        return "invalid", {}
    if "slack" not in enabled:
        return "channel_disabled", {}
    rule = release["rule"]
    channel = (
        channels.get(name)
        if type(name) is str and type(rule) is str and name in named.get(rule, ())
        else None
    )
    if channel is None or not SLACK_TEAM_CHANNEL.fullmatch(channel):
        return "slack_channel_unlisted", {}
    operation = _operation("slack_message")
    token = credentials.get(operation.secret_name)
    if not token:
        return "invalid", {}
    credential = "Bearer " + token
    _check_base_url(public_base_url)
    blocks = slack_payload(payload, kind)
    last = _last_blocks(_last_line(release, "channel"))
    message: dict[str, object] = {"channel": channel, **SLACK_CONSTANTS}
    if kind == "changed":
        thread = release["slack_thread"]
        if (
            type(thread) is not dict
            or set(thread) != {"channel", "ts"}
            or type(thread["ts"]) is not str
            or not SLACK_TS.fullmatch(thread["ts"])
        ):
            return "invalid", {}
        if thread["channel"] != channel:
            # The name stands for another channel now, without this thread.
            return "slack_channel_changed", {}
        message |= {
            "thread_ts": thread["ts"],
            "text": FALLBACK_CHANGED,
            "blocks": [*blocks, *last],
        }
        if last:
            # The channel learns only here that the alert goes quiet, and who does
            # not follow the thread would miss it. So Slack shows it there too.
            message["reply_broadcast"] = True
    else:
        linked = _message_link(default_ui(ui), release, public_base_url)
        if linked is not None:
            blocks = [*blocks, _link_section(*linked)]
        message |= {"text": FALLBACK_FIRED, "blocks": [*blocks, *last]}
    body = json.dumps(message).encode()
    if len(body) > MAX_BODY:
        return "too_large", {}
    reason = await _slack_channel(channel, key, credential)
    if reason != "ok":
        return reason, {}
    reference: Reference = {}
    refused: list[str] = []

    def post_answer(answer: bytes) -> None:
        parsed = json.loads(answer)
        if not isinstance(parsed, dict):
            raise ValueError("slack_response")
        if parsed.get("ok") is False:
            refused.append(_slack_refusal(parsed))
            return
        if parsed.get("ok") is not True:
            raise ValueError("slack_response")
        ts = parsed.get("ts")
        if (
            kind == "fired"
            and parsed.get("channel") == channel
            and type(ts) is str
            and SLACK_TS.fullmatch(ts)
        ):
            reference.update(channel=channel, ts=ts)

    result = await SyncSender(operation, operation.origin).send(
        key, body, credential, acknowledge=post_answer
    )
    if result.reason == "ok" and refused:
        return refused[0], {}
    if result.status == 429:
        # Slack took nothing: the database lets the message wait and go again.
        return "slack_busy", {}
    reason = _posted(result.reason)
    return reason, _kept(reference, reason, token)


def _slack_refusal(answer: Mapping[str, object]) -> str:
    error = answer.get("error")
    return SLACK_REFUSALS.get(error if type(error) is str else "", "slack_refused")


async def _slack_channel(channel: str, key: str, credential: str) -> str:
    """`ok`, or why nothing may go to this channel now. Asked once, and an
    answer that never came or says too little sends nothing."""
    operation = _operation("slack_channel")
    found: list[str] = []

    def answer(body: bytes) -> None:
        parsed = json.loads(body)
        if not isinstance(parsed, dict):
            raise ValueError("slack_response")
        if parsed.get("ok") is False:
            reason = _slack_refusal(parsed)
            found.append(
                "slack_channel_unchecked"
                if reason in ("slack_refused", "slack_busy", "callback")
                else reason
            )
            return
        about = parsed.get("channel")
        if (
            parsed.get("ok") is not True
            or not isinstance(about, dict)
            or about.get("id") != channel
        ):
            raise ValueError("slack_response")
        if about.get("is_im") is not False or about.get("is_mpim") is not False:
            found.append("slack_channel_missing")
        elif about.get("is_archived") is not False:
            found.append("slack_channel_archived")
        elif (
            about.get("is_ext_shared") is not False
            or about.get("is_pending_ext_shared") is True
        ):
            found.append("slack_channel_shared")
        elif about.get("is_member") is not True:
            found.append("slack_channel_not_member")
        else:
            found.append("ok")

    result = await SyncSender(operation, operation.origin).send(
        key,
        urlencode({"channel": channel}).encode(),
        credential,
        acknowledge=answer,
    )
    if result.reason != "ok" or len(found) != 1:
        return "slack_channel_unchecked"
    return found[0]


def _posted(reason: str) -> str:
    """What a post ended as. `invalid` says everywhere else that nothing left,
    and uses up none of an alert's limit. Here the provider's answer did not fit
    the sender, after the message left."""
    return "callback" if reason == "invalid" else reason


def _kept(reference: Reference, reason: str, token: str) -> Reference:
    """The reference to store: only after a send that worked, and never one
    in which a provider reflected the credential."""
    if reason != "ok" or any(token in value for value in reference.values()):
        return {}
    return reference


Send = Callable[[Mapping[str, object], str], Coroutine[Any, Any, tuple[str, Reference]]]


def _deliver_one(
    connection: psycopg.Connection[tuple[object, ...]],
    queue: Literal["alert_message", "alert_channel"],
    handle: str,
    send: Send,
    last: str | None = None,
) -> None:
    """Wait for the api's review of one claimed event, send what it released,
    and finish it. Never sent twice here: an uncertain send stays a failure, and
    the database alone lets a channel's message that surely never left go again,
    under a new claim. `last` is the day, week or month in which the alert's limit
    allows no message after it."""
    finish = f"select public.{queue}_finish(%s,%s,%s::jsonb)"
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        row = connection.execute(
            f"select public.{queue}_release(%s)", (handle,)
        ).fetchone()
        release = None if row is None else row[0]
        if release is not None:
            if isinstance(release, dict) and release.get("send") is False:
                # The database already ended the event; nothing is sent.
                return
            reason: str = "invalid"
            reference: Reference = {}
            if isinstance(release, dict) and release.get("send") is True:
                try:
                    reason, reference = asyncio.run(
                        send({**release, "last": last}, handle)
                    )
                except (ValueError, KeyError, TypeError):
                    reason, reference = "invalid", {}
            connection.execute(finish, (handle, reason, json.dumps(reference)))
            return
        time.sleep(0.2)
    connection.execute(finish, (handle, "sender_failed", "{}"))


def _next_event(
    connection: psycopg.Connection[tuple[object, ...]],
    queue: Literal["alert_message", "alert_channel"],
    send: Send,
) -> bool:
    """Deliver one due event of an alert queue, if there is one."""
    with connection.transaction():
        row = connection.execute(f"select public.{queue}_take()").fetchone()
    if row is None or row[0] is None:
        return False
    claim = row[0]
    if (
        not isinstance(claim, dict)
        or not {"handle"} <= set(claim) <= {"handle", "last"}
        or type(claim["handle"]) is not str
        or not HANDLE.fullmatch(claim["handle"])
        or claim.get("last") not in (None, *LAST_PER)
    ):
        raise ValueError(f"{queue}_take")
    _deliver_one(connection, queue, claim["handle"], send, claim.get("last"))
    return True


def deliver_next(
    connection: psycopg.Connection[tuple[object, ...]],
    *,
    enabled: tuple[str, ...],
    credentials: Mapping[str, str],
    email_from: str,
    public_base_url: str,
    ui: Mapping[str, Any],
    value_names: ValueNames | None = None,
    messages_first: bool = True,
    slack_channels: Mapping[str, str] | None = None,
    alert_channels: Mapping[str, Sequence[str]] | None = None,
) -> bool:
    """Deliver one unit of work: an alert message event, or a batch of the
    older queue with its digests and questions. The caller varies which queue
    goes first, so a long line in one never holds up the other. A project that
    lists Slack channels has at most one event a check for each, so those go
    before the messages to people."""
    if not connection.autocommit:
        raise ValueError("notification_requires_autocommit")

    def to_person(
        release: Mapping[str, object], key: str
    ) -> Coroutine[Any, Any, tuple[str, Reference]]:
        return send_message(
            release,
            enabled=enabled,
            credentials=credentials,
            email_from=email_from,
            public_base_url=public_base_url,
            key=key,
            ui=ui,
        )

    def to_channel(
        release: Mapping[str, object], key: str
    ) -> Coroutine[Any, Any, tuple[str, Reference]]:
        return send_channel_message(
            release,
            channels=slack_channels or {},
            named=alert_channels or {},
            enabled=enabled,
            credentials=credentials,
            public_base_url=public_base_url,
            key=key,
            ui=ui,
        )

    def message() -> bool:
        if slack_channels and _next_event(connection, "alert_channel", to_channel):
            return True
        return _next_event(connection, "alert_message", to_person)

    def batch() -> bool:
        return _next_batch(
            connection,
            enabled=enabled,
            credentials=credentials,
            email_from=email_from,
            public_base_url=public_base_url,
            ui=ui,
            value_names=value_names,
        )

    first, second = (message, batch) if messages_first else (batch, message)
    return first() or second()


def _next_batch(
    connection: psycopg.Connection[tuple[object, ...]],
    *,
    enabled: tuple[str, ...],
    credentials: Mapping[str, str],
    email_from: str,
    public_base_url: str,
    ui: Mapping[str, Any],
    value_names: ValueNames | None,
) -> bool:
    """Deliver one due batch of the older queue, if there is one."""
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
            if release.get("send") is False:
                # Every message of it was refused; the database already ended them.
                return True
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
