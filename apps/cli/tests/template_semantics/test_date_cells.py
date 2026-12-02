from decimal import Decimal

from metrics_book.template_semantics.check import close


def test_calendar_comparison_uses_the_column_meaning() -> None:
    day, timestamp = "2026-09-01", "2026-09-01T00:00:00Z"
    assert close([day], [timestamp], Decimal(0), [{"semantic_type": "date"}])
    assert not close([day], [timestamp], Decimal(0), [{"semantic_type": "text"}])
    assert not close(
        [day], ["2026-09-01T00:00:01Z"], Decimal(0), [{"semantic_type": "date"}]
    )
