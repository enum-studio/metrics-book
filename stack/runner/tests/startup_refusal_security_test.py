from pathlib import Path

import pytest

from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book_runner.cli import startup_refusal
from metrics_book_runner.warehouses import WarehouseError, WarehouseRefusal, duckdb

MEASURED = {"field": "/store/marts", "value": 1000, "suggestion": "set the ACL"}


@pytest.mark.parametrize(
    ("raised", "code"),
    [
        (
            RefusalError(
                [Refusal("bad code; login=synthetic", "bytes", 7, "fit", "free disk")]
            ),
            "sync_startup_refused",
        ),
        (WarehouseError("export_permissions", **MEASURED), "export_permissions"),
        (
            WarehouseError('{"code": "x", "detail": "login=abc"}', **MEASURED),
            "sync_startup_refused",
        ),
        (
            WarehouseError("copy failed; export_revoke_failed (1)", **MEASURED),
            "sync_startup_refused",
        ),
        (
            WarehouseRefusal(
                "export_copy_failed",
                field="bytes",
                value=7,
                rule="a copy must fit",
                suggestion="free disk",
            ),
            "export_copy_failed",
        ),
        (
            WarehouseRefusal(
                "bad code; login=abc",
                field="bytes",
                value=7,
                rule="a copy must fit",
                suggestion="free disk",
            ),
            "sync_startup_refused",
        ),
    ],
)
def test_a_startup_refusal_code_is_always_a_stable_code(
    raised: WarehouseError | RefusalError, code: str
) -> None:
    refusal = startup_refusal(raised)
    assert refusal is not None
    assert refusal["code"] == code
    assert refusal["stage"] == "sync_startup_refused"


def test_a_startup_refusal_carries_its_rule_when_it_has_one() -> None:
    refusal = startup_refusal(
        WarehouseError("export_permissions", rule="an owner sets it", **MEASURED)
    )
    assert refusal == {
        "stage": "sync_startup_refused",
        "code": "export_permissions",
        "field": "/store/marts",
        "value": 1000,
        "rule": "an owner sets it",
        "suggestion": "set the ACL",
    }


@pytest.mark.parametrize("missing", ["field", "value", "suggestion"])
def test_a_refusal_that_measured_nothing_has_no_json_line(missing: str) -> None:
    details = {**MEASURED, missing: None}
    assert startup_refusal(WarehouseError("export_permissions", **details)) is None


def test_a_failed_revoke_keeps_the_refusal_rule(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def fail_revoke(marts: Path, run_id: str) -> None:
        raise OSError("no")

    monkeypatch.setattr(duckdb, "revoke_published_input_access", fail_revoke)
    original = WarehouseError("export_permissions", rule="an owner sets it", **MEASURED)
    with pytest.raises(WarehouseError) as raised:
        duckdb.revoke_after_failure(Path("/store/marts"), "run", original)
    assert raised.value.rule == "an owner sets it"
