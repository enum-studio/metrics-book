from pathlib import Path

import pytest

from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.load import ExceptionRecord, load_conventions
from metrics_book.output.refusal import RefusalError


@pytest.mark.parametrize(
    "rule,target",
    [
        ("models.prefixes", "path: transform/models/orders.sql"),
        ("columns.date_suffix", "name: orders"),
        ("metrics.count_prefix", "name: orders"),
        ("sql.not_equal", "name: orders"),
        ("sql.line_length", "path: transform/models/orders.sql"),
    ],
)
def test_exception_target_kind_is_validated(
    tmp_path: Path, rule: str, target: str
) -> None:
    with pytest.raises(RefusalError) as caught:
        load_conventions(
            tmp_path,
            text=(
                f"format: 1\nexceptions:\n  - rule: {rule}\n"
                f"    {target}\n    reason: Legacy name\n"
            ),
        )
    assert "conventions.exception_invalid" in {r.code for r in caught.value.refusals}


def test_candidate_exception_is_not_matched_until_a_finding_is_waived() -> None:
    record = ExceptionRecord("models.prefixes", "Legacy", name="customer_orders")
    exceptions = Exceptions((record,))
    assert exceptions.rules("customer_orders", ["models.prefixes"]) == {
        "models.prefixes"
    }
    assert exceptions.matched == set()
    assert exceptions.waives("models.prefixes", "customer_orders")
    assert exceptions.matched == {record}
