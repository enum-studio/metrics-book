"""The quality score reveals documentation and test state, never data values
(docs/specs/2026-11-30-quality-score.md, Security). A failing dbt test's
message, its compiled SQL and the values in either never reach quality_score,
and a row the database refuses is skipped and logged without stopping the
write of the others."""

from collections.abc import Iterator
from pathlib import Path

import pytest
from jobs.quality_score_support import (
    FAILING_MESSAGE,
    catalog,
    check,
    document,
    resource,
    save_build,
    write_document,
)

from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs import quality_score as quality

LEAKS = ("ann.secret@example.com", "4711.13", "select", "where", "configured")


@pytest.fixture
def built(context: JobContext, tmp_path: Path) -> Iterator[JobContext]:
    save_build(context, tmp_path / "build")
    with catalog(context.connection, hours_ago=2):
        yield context


def test_a_failing_test_message_never_reaches_the_score(built: JobContext) -> None:
    write_document(built.project.root, document())

    quality.run(built)

    (text,) = built.connection.execute(
        "select string_agg(checks::text || dimensions::text, ' ') from quality_score"
    ).fetchone() or ("",)
    assert "1 of 2 tests passing" in text
    for leak in (*LEAKS, FAILING_MESSAGE):
        assert leak.casefold() not in text.casefold(), leak


def test_a_row_the_database_refuses_is_skipped_and_logged(
    built: JobContext, capsys: pytest.CaptureFixture[str]
) -> None:
    hostile = [
        resource(
            "model", "dbt_model:a/b", 1, [check("tests", "tests_pass", 100, None)]
        ),
        resource(
            "model",
            "dbt_model:labelled",
            1,
            [check("tests", "tests_pass", 100, None)],
            label="new\nline",
        ),
        resource(
            "source",
            "raw_table:long.detail",
            1,
            [check("documentation", "description", 100, 0.0, detail="x" * 501)],
        ),
        resource("model", "model:wrong_prefix", 1, [check("tests", "x", 1, 1.0)]),
    ]
    write_document(built.project.root, document(*hostile))

    with pytest.raises(quality.QualityError, match=r"quality\.rows_refused"):
        quality.run(built)

    keys = built.connection.execute(
        "select resource_kind || ':' || resource_key from quality_score order by 1"
    ).fetchall()
    assert [k for (k,) in keys] == [
        "dataset:shop",
        "metric:shop.total_sales",
        "model:fct_orders",
        "source:raw.orders",
    ]
    (skipped,) = built.connection.execute(
        "select detail->'skipped' from run_step where name = 'quality_score'"
    ).fetchone() or (None,)
    assert skipped == {
        "quality_score_resource_key_check": 1,
        "quality_score_label_check": 1,
        "quality_score_checks_check": 1,
        "key_prefix": 1,
    }
    errors = capsys.readouterr().err
    assert "mbr: quality.skipped model quality_score_resource_key_check" in errors
    assert "a/b" not in errors and "new\nline" not in errors


def test_one_resources_checks_never_name_another_resource(built: JobContext) -> None:
    write_document(built.project.root, document())

    quality.run(built)

    for kind, key, others in (
        ("metric", "shop.total_sales", ("fct_orders", "raw.orders")),
        ("dataset", "shop", ("fct_orders", "raw.orders", "total_sales")),
        ("model", "fct_orders", ("raw.orders", "total_sales")),
        ("source", "raw.orders", ("fct_orders", "total_sales")),
    ):
        (text,) = built.connection.execute(
            "select checks::text from quality_score "
            "where resource_kind = %s and resource_key = %s",
            (kind, key),
        ).fetchone() or ("",)
        for other in others:
            assert other not in text, (kind, other)


def test_a_check_keeps_only_the_nine_known_keys(built: JobContext) -> None:
    sneaky = resource(
        "model",
        "dbt_model:extra",
        1,
        [{**check("tests", "tests_pass", 100, None), "note": "ann.secret@example.com"}],
    )
    write_document(built.project.root, document(sneaky))

    quality.run(built)

    (checks,) = built.connection.execute(
        "select checks from quality_score where resource_key = 'extra'"
    ).fetchone() or ([],)
    assert len(quality.CHECK_KEYS) == 9
    assert {key for c in checks for key in c} == set(quality.CHECK_KEYS)


def test_an_unknown_kind_is_never_logged_raw(
    built: JobContext, capsys: pytest.CaptureFixture[str]
) -> None:
    odd = resource("secret-kind", "x:y", 1, [check("tests", "x", 1, 1.0)])
    write_document(built.project.root, document(odd))

    with pytest.raises(quality.QualityError, match=r"quality\.rows_refused"):
        quality.run(built)

    errors = capsys.readouterr().err
    assert "mbr: quality.skipped unknown key_prefix" in errors
    assert "secret-kind" not in errors
