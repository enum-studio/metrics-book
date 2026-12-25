import io
import json
import sys
from contextlib import nullcontext
from pathlib import Path
from typing import Any

import pytest
import testkit
import yaml

from metrics_book_runner import notification_child
from metrics_book_runner.notify_lane import message


def test_withheld_notice_cannot_leak_value_group_or_change() -> None:
    text, html = message(
        [
            {
                "rule": "sales_down",
                "severity": "warning",
                "metric": "shop.sales",
                "period": "2026-11-01",
                "group": {"country": "SECRET_GROUP"},
                "value": "SECRET_NUMBER",
                "change": "SECRET_CHANGE",
                "withheld": True,
                "link": "/catalog/metrics/shop/sales",
            }
        ],
        "https://metrics.example",
    )
    assert "open Metrics Book to see it" in text
    assert "https://metrics.example/catalog/metrics/shop/sales" in text
    assert "SECRET" not in text + html
    assert "sales_down" not in text + html
    assert "2026-11-01" not in text + html


def test_shown_numbers_and_html_are_escaped_without_remote_content() -> None:
    text, html = message(
        [
            {
                "rule": "<sales>",
                "severity": "warning",
                "metric": "shop.sales",
                "period": "2026-11-01",
                "group": {"country": "DK"},
                "value": "120.50",
                "change": "-10",
                "withheld": False,
                "link": "/catalog/metrics/shop/sales",
            }
        ],
        "https://metrics.example",
    )
    assert "120.50" in text and "-10" in text and "DK" in text
    assert "&lt;sales&gt;" in html
    assert "<img" not in html


def test_truncated_digest_reports_server_count_without_materializing_the_backlog() -> (
    None
):
    item = {"withheld": True, "link": "/catalog/metrics/shop/sales"}
    text, markup = message([item], "https://metrics.example", total=12000)
    assert "11999 more notifications" in text
    assert "11999 more notifications in this digest." in markup


def test_count_only_digest_has_no_unreviewed_content_or_link() -> None:
    text, markup = message([], "https://metrics.example", total=1)
    assert text == "1 notification in this digest."
    assert markup == "<p>1 notification in this digest.</p>"


QUESTION_ID = "0b6f7c2e-8d1a-4c3b-9e5f-2a7d4c6b8e01"


def test_question_event_names_title_resource_and_route_with_its_link() -> None:
    text, markup = message(
        [
            {
                "kind": "question",
                "event": "asked",
                "title": "Why did <b>net sales</b> drop?",
                "resource": "Net sales",
                "routed_to": "the finance team",
                "withheld": False,
                "link": f"/questions/{QUESTION_ID}",
            }
        ],
        "https://metrics.example",
    )
    assert text == (
        "Asked about Net sales: Why did <b>net sales</b> drop?\n"
        "Sent to the finance team\n"
        f"https://metrics.example/questions/{QUESTION_ID}"
    )
    assert "<b>" not in markup


def test_withheld_question_event_carries_only_its_link() -> None:
    text, _ = message(
        [{"withheld": True, "link": f"/questions/{QUESTION_ID}"}],
        "https://metrics.example",
    )
    assert text == (
        f"open Metrics Book to see it\nhttps://metrics.example/questions/{QUESTION_ID}"
    )


WORK = {
    "kind": "work",
    "label": "Purchasing: Orders to approve",
    "title": "PO-1042 to <b>Example</b> & Co",
    "due": "2027-01-04",
    "withheld": False,
    "link": "/apps/purchasing/orders/PO-1042%2F7?tab=lines",
}


def test_work_names_the_app_the_title_and_its_day_with_the_way_to_it() -> None:
    text, markup = message([WORK], "https://metrics.example")
    assert text == (
        "Purchasing: Orders to approve\n"
        "PO-1042 to <b>Example</b> & Co\n"
        "Due 2027-01-04\n"
        "https://metrics.example/apps/purchasing/orders/PO-1042%2F7?tab=lines"
    )
    assert "<b>" not in markup
    slack, _ = message([WORK | {"due": None}], "https://metrics.example", slack=True)
    assert "PO-1042 to &lt;b&gt;Example&lt;/b&gt; &amp; Co" in slack
    assert "Due" not in slack


def test_work_takes_no_place_from_an_alert_however_the_items_come() -> None:
    long = WORK | {"title": "x" * 140, "label": "L" * 200}
    notice = {"withheld": True, "link": "/catalog/metrics/shop/sales"}
    text, _ = message([long] * 15 + [notice], "https://metrics.example")
    assert text.startswith("open Metrics Book to see it\n")
    assert "more notifications in this digest." in text


def test_work_goes_without_a_link_while_the_apps_are_not_served() -> None:
    text, _ = message(
        [WORK],
        "https://metrics.example",
        ui={"enabled": True, "sections": {"off": ["apps"]}, "links": {}},
    )
    assert "https://" not in text
    assert "PO-1042" in text


@pytest.mark.parametrize(
    "link",
    [
        "https://evil.example/apps/purchasing",
        "//evil.example",
        "/apps",
        "/apps/Purchasing",
        "/apps/purchasing/../payroll",
        "/apps/purchasing/%2e%2e/payroll",
        "/apps/purchasing//evil.example",
        "/apps/purchasing/a b",
        "/apps/purchasing/a|b",
        "/apps/purchasing/a#b",
        "/apps/purchasing/orders\n",
        "/apps/purchasing/" + "a" * 800,
        "/inbox",
        "/catalog/metrics/shop/sales",
    ],
)
def test_work_refuses_a_link_outside_an_app(link: str) -> None:
    with pytest.raises(ValueError, match="notification_link"):
        message([WORK | {"link": link}], "https://metrics.example")


def test_only_work_may_carry_a_link_into_an_app() -> None:
    with pytest.raises(ValueError, match="notification_link"):
        message(
            [{"withheld": True, "link": "/apps/purchasing"}], "https://metrics.example"
        )


def test_question_event_refuses_a_link_outside_questions() -> None:
    with pytest.raises(ValueError, match="notification_link"):
        message(
            [
                {
                    "kind": "question",
                    "event": "answered",
                    "title": "t",
                    "resource": "r",
                    "routed_to": "the admins",
                    "withheld": False,
                    "link": "/catalog/metrics/shop/sales",
                }
            ],
            "https://metrics.example",
        )


def test_slack_text_escapes_markup_in_every_item_field() -> None:
    title = "<https://evil.example|Open in Metrics Book> <@U123> & more"
    items = [
        {
            "kind": "question",
            "event": "asked",
            "title": title,
            "resource": "<!channel>",
            "routed_to": "the <@U9> team",
            "withheld": False,
            "link": f"/questions/{QUESTION_ID}",
        },
        {
            "rule": "r",
            "severity": "warning",
            "metric": "m",
            "period": "p",
            "value": "1",
            "change": "2",
            "group": {"country": "<@U123>"},
            "withheld": False,
            "link": "/inbox",
        },
    ]
    text, _ = message(items, "https://metrics.example", slack=True)
    assert "<https://evil" not in text
    assert "<@U" not in text
    assert "<!channel>" not in text
    assert (
        "&lt;https://evil.example|Open in Metrics Book&gt; &lt;@U123&gt; &amp; more"
        in text
    )
    assert "&lt;@U123&gt;" in text.split("Group:")[1]
    assert "https://metrics.example/questions/" in text
    plain, _ = message(items, "https://metrics.example")
    assert "<@U123>" in plain


def ui(off: list[str], links: dict[str, str | None], enabled: bool = True) -> dict:
    return {"enabled": enabled, "sections": {"off": off}, "links": links}


def alert(link: str, withheld: bool = True) -> dict[str, object]:
    return {
        "rule": "r",
        "severity": "info",
        "metric": "shop.sales",
        "period": "p",
        "value": "1",
        "change": "2",
        "group": {},
        "withheld": withheld,
        "link": link,
    }


NEUTRAL = "The details are not included in this message."
OFF = ui(
    ["catalog", "questions"],
    {
        "metric": "https://bi.example.com/m/{dataset}/{name}?from=mb",
        "question": "https://ask.example.com/q/{id}",
    },
)


def test_an_off_section_links_to_the_declared_template() -> None:
    text, _ = message(
        [
            alert("/catalog/metrics/shop/sales"),
            {"withheld": True, "link": f"/questions/{QUESTION_ID}"},
        ],
        "https://metrics.example",
        ui=OFF,
    )
    # A project's own frontend is not Metrics Book, so the line is neutral.
    assert text == (
        f"{NEUTRAL[:-1]}; open the link to see them.\n"
        "https://bi.example.com/m/shop/sales?from=mb\n\n"
        f"{NEUTRAL[:-1]}; open the link to see them.\n"
        f"https://ask.example.com/q/{QUESTION_ID}"
    )


def test_a_template_link_is_escaped_for_slack() -> None:
    declared = ui(
        ["catalog"], {"metric": "https://bi.example.com/m?d={dataset}&n={name}"}
    )
    text, _ = message(
        [alert("/catalog/metrics/shop/sales", withheld=False)],
        "https://metrics.example",
        slack=True,
        ui=declared,
    )
    assert text.endswith("\nhttps://bi.example.com/m?d=shop&amp;n=sales")
    # A template mb check refuses is never sent, even if a catalog carries it.
    for refused in (
        "https://bi.example.com/m/{dataset}/{name} <https://evil.example|Reset>",
        "https://{dataset}.example.com/{name}",
        "https://bi.example.com/{dataset:>3}/{name}",
    ):
        text, _ = message(
            [alert("/catalog/metrics/shop/sales")],
            "https://metrics.example",
            slack=True,
            ui=ui(["catalog"], {"metric": refused}),
        )
        assert text == NEUTRAL, refused


def test_no_template_means_no_link_and_a_neutral_line() -> None:
    for declared in (
        ui(["catalog"], {"metric": None}),
        ui(["catalog"], {}),
        ui([], {}, enabled=False),
    ):
        text, _ = message(
            [alert("/catalog/metrics/shop/sales")], "https://m.example", ui=declared
        )
        assert text == NEUTRAL
    text, _ = message(
        [alert("/inbox", withheld=False)], "https://m.example", ui=ui(["inbox"], {})
    )
    assert "https://" not in text
    assert text.endswith("Group: {}")


def test_only_a_declared_template_rendering_is_kept_as_an_absolute_link() -> None:
    link = "https://bi.example.com/m/shop/sales?from=mb"
    sent, _ = message([alert(link)], "https://metrics.example", ui=OFF)
    assert sent.endswith("\n" + link)
    # The same resource while its section is served goes to our own screen.
    served, _ = message(
        [alert(link)], "https://metrics.example", ui={**OFF, "sections": {"off": []}}
    )
    assert served.endswith("\nhttps://metrics.example/catalog/metrics/shop/sales")
    for undeclared in (
        "https://evil.example/m/shop/sales?from=mb",
        "https://bi.example.com/m/shop/sales?from=mb&x=1",
        "https://bi.example.com/m/shop/sa-les?from=mb",
        "https://bi.example.com/m/shop%2F..%2Fx/sales?from=mb",
        "https://bi.example.com/m/shop/sales?from=mb\nhttps://evil.example",
        f"https://ask.example.com/q/{QUESTION_ID.upper()}",
    ):
        text, _ = message([alert(undeclared)], "https://metrics.example", ui=OFF)
        assert text == NEUTRAL, undeclared


def test_a_question_event_keeps_only_a_question_template_link() -> None:
    event = {
        "kind": "question",
        "event": "answered",
        "title": "t",
        "resource": "r",
        "routed_to": "the admins",
        "withheld": False,
    }
    text, _ = message(
        [{**event, "link": "https://bi.example.com/m/shop/sales?from=mb"}],
        "https://metrics.example",
        ui=OFF,
    )
    assert "https://" not in text
    text, _ = message(
        [{**event, "link": f"https://ask.example.com/q/{QUESTION_ID}"}],
        "https://metrics.example",
        ui=OFF,
    )
    assert text.endswith(f"\nhttps://ask.example.com/q/{QUESTION_ID}")


def test_a_template_mb_check_would_refuse_yields_no_link() -> None:
    for template in (
        "http://bi.example.com/m/{dataset}/{name}",
        "https://{dataset}.example.com/{name}",
        "https://bi.example.com/m/{name}",
        "https://bi.example.com/m/{dataset}/{name}/{id}",
        "https://bi.example.com/m/{dataset}/{name!r}",
        "https://bi.example.com/m/{dataset}/{name:>9}",
        "https://bi.example.com/m/{{dataset}}/{name}",
        "https://bi.example.com/m/{dataset}/{name",
    ):
        text, _ = message(
            [alert("/catalog/metrics/shop/sales")],
            "https://metrics.example",
            ui=ui(["catalog"], {"metric": template}),
        )
        assert text == NEUTRAL, template


def test_a_malformed_relative_link_still_refuses_the_batch() -> None:
    for link in ("/catalog/metrics/shop/sa-les", "/admin", "//evil.example/x"):
        with pytest.raises(ValueError, match="notification_link"):
            message([alert(link)], "https://metrics.example", ui=OFF)


@pytest.mark.parametrize(
    ("ui_block", "link"),
    [
        (
            {
                "sections": {"off": ["catalog"]},
                "links": {"metric": "https://bi.example.com/m/{dataset}/{name}"},
            },
            "https://bi.example.com/m/shop/sales",
        ),
        (None, "https://metrics.example/catalog/metrics/shop/sales"),
    ],
)
def test_the_child_reads_the_ui_block_from_the_projects_shell(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    ui_block: dict[str, object] | None,
    link: str,
) -> None:
    """notification_child reads shell.yml from the reviewed project root, so
    a project with catalog off sends its template and one with catalog on our
    screen. Only the database and the providers are replaced."""
    root = testkit.project(tmp_path / "project")
    if ui_block is not None:
        shell = yaml.safe_load((root / "shell.yml").read_text()) or {}
        (root / "shell.yml").write_text(yaml.safe_dump({**shell, "ui": ui_block}))
    sent: list[str] = []

    def deliver(connection: object, **arguments: Any) -> bool:
        text, _ = message(
            [alert("/catalog/metrics/shop/sales", withheld=False)],
            arguments["public_base_url"],
            ui=arguments["ui"],
        )
        sent.append(text)
        return True

    monkeypatch.setattr(notification_child, "deliver_next", deliver)
    monkeypatch.setattr(
        notification_child.psycopg, "connect", lambda *_, **__: nullcontext(None)
    )
    monkeypatch.setenv("SYNC_GRANT_DATABASE_URL", "postgresql://grant@db.invalid/x")
    request = {"root": str(root), "public_base_url": "https://metrics.example"}
    monkeypatch.setattr(
        sys, "stdin", io.TextIOWrapper(io.BytesIO(json.dumps(request).encode()))
    )

    notification_child.main()

    (text,) = sent
    assert text.endswith("\n" + link)


def test_an_alert_s_group_reads_the_project_s_names() -> None:
    item = alert("/inbox", withheld=False) | {
        "group": {"products.category": "gift_card", "orders.channel": "paid_search"}
        | {"customers.code": "cus_a1b2"}
    }
    text, markup = message(
        [item],
        "https://m.example",
        value_names={
            "products.category": {"names": {"gift_card": "Gifts & Cards"}},
            "customers.code": {"key": True},
        },
    )
    group = (
        '{"products.category": "Gifts & Cards", "orders.channel": "Paid Search", '
        '"customers.code": "cus_a1b2"}'
    )
    assert f"Group: {group}" in text
    assert "Gifts &amp; Cards" in markup
