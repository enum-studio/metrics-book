import pytest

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
