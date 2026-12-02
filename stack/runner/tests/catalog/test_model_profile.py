"""Profiler SQL returns only bounded aggregate counts."""

import duckdb
from psycopg.sql import Identifier

from metrics_book_runner.warehouses.model_profile import (
    ROW_LIMIT,
    ModelProfile,
    apply_declared_role,
    profile_kinds,
    profile_query,
    profile_result,
    profile_rows,
    profile_types_query,
)


def _profile(
    db: duckdb.DuckDBPyConnection,
    fields: tuple[str, ...],
    identifiers: frozenset[str] = frozenset(),
) -> ModelProfile:
    table = Identifier("orders")
    types = db.execute(profile_types_query(table, fields).as_string()).fetchone()
    kinds = profile_kinds(types, len(fields))
    assert kinds is not None
    query = profile_query(table, fields, kinds, identifiers=identifiers)
    result = db.execute(query.as_string()).fetchone()
    assert result is not None
    decoded = profile_result((*kinds, *result), fields, identifiers=identifiers)
    assert decoded is not None
    return decoded


def test_profile_classifies_types_and_counts_without_returning_rows() -> None:
    fields = (
        "seq",
        "accepted",
        "amount",
        "rate",
        "business_day",
        "arrived",
        "country",
        "note",
        "contact",
        "order_id",
    )
    with duckdb.connect() as db:
        db.execute(
            """
            create table orders as select
                i - 1 as seq,
                case when i = 0 then null else i % 2 = 1 end as accepted,
                cast(i - 1 as decimal(8, 2)) as amount,
                case when i = 0 then 'nan'::float
                    when i = 1 then 'inf'::float else i::float end as rate,
                case when i = 0 then date '3000-01-01'
                    else date '2000-01-01' end as business_day,
                case when i = 0 then timestamp '3000-01-01 00:00:00'
                    else timestamp '2000-01-01 00:00:00' end as arrived,
                case when i = 0 then null
                    when i % 2 = 0 then 'DK' else 'SE' end as country,
                case when i = 0 then '' when i = 1 then ' \t'
                    else 'A distinct private example ' || i end as note,
                'private' || i || '@example.test' as contact,
                'order-' || i as order_id
            from range(25) t(i)
            """
        )
        profile = _profile(db, fields)
    assert profile["row_count"] == 25
    assert not profile["sampled"]
    columns = {column["name"]: column for column in profile["columns"]}
    assert {
        name: column["classification"]["role"] for name, column in columns.items()
    } == dict(
        zip(
            fields,
            (
                "integer",
                "boolean",
                "decimal",
                "float",
                "date",
                "timestamp",
                "category",
                "text",
                "structured_text",
                "identifier",
            ),
            strict=True,
        )
    )
    assert columns["accepted"]["metrics"] == {"true_count": 12, "false_count": 12}
    assert columns["accepted"]["null_count"] == 1
    assert columns["amount"]["metrics"] == {
        "zero_count": 1,
        "negative_count": 1,
        "positive_count": 23,
        "non_finite_count": 0,
    }
    assert columns["rate"]["metrics"]["non_finite_count"] == 2
    assert columns["business_day"]["metrics"]["future_count"] == 1
    assert columns["arrived"]["metrics"]["future_count"] == 1
    assert columns["country"]["distinct_count"] == 2
    assert columns["note"]["metrics"]["blank_count"] == 1
    assert columns["note"]["metrics"]["whitespace_count"] == 1
    assert columns["note"]["metrics"]["length_9_to_32_count"] == 23
    assert columns["contact"]["metrics"]["format_match_count"] == 25
    assert "private" not in str(profile)


def test_profile_flags_a_partial_sample_and_never_counts_the_sentinel() -> None:
    fields = ("id",)
    with duckdb.connect() as db:
        db.execute(
            "create table orders as select range as id from range(?)", [ROW_LIMIT + 1]
        )
        profile = _profile(db, fields)
    assert profile["row_count"] == ROW_LIMIT
    assert profile["sampled"]
    assert profile["sample_limit"] == ROW_LIMIT
    assert profile["columns"][0]["distinct_count"] == ROW_LIMIT
    assert profile_rows((True, ROW_LIMIT - 1, 0, 0), fields, ("unknown",)) is None
    assert profile_rows((False, 5, 2, 3), fields, ("unknown",)) is None


def test_implicit_integer_keys_return_multiplicity_without_values() -> None:
    fields = ("customer_id", "order_key", "quantity")
    table = Identifier("orders")
    with duckdb.connect() as db:
        db.execute(
            """create table orders as
               select 70100000000000::bigint + i as customer_id,
                      99100000000000::bigint + i % 3 as order_key,
                      i % 20 as quantity from range(25) t(i)
               union all select null, null, null"""
        )
        kinds = ("integer", "integer", "integer")
        row = db.execute(profile_query(table, fields, kinds).as_string()).fetchone()
        assert row is not None
        assert "701000000000" not in repr(row)
        assert "991000000000" not in repr(row)
        profile = _profile(db, fields)
    key, repeated, quantity = profile["columns"]
    for column in (key, repeated):
        assert column["classification"]["role"] == "identifier"
        assert column["classification"]["reason"] == "id_shape"
        assert column["null_count"] == 1
        assert "numeric_distribution" not in column
    assert key["metrics"] == {"duplicate_key_count": 0, "unique_key_count": 25}
    assert repeated["metrics"] == {"duplicate_key_count": 3, "unique_key_count": 0}
    assert quantity["classification"]["role"] == "integer"
    assert quantity["numeric_distribution"]["max"] == "19"


def test_explicit_identifier_role_never_measures_scalar_distributions() -> None:
    fields = ("encoded_number", "business_day", "event_time")
    identifiers = frozenset(fields)
    table = Identifier("orders")
    with duckdb.connect() as db:
        db.execute(
            """create table orders as select * from (values
                (87654321.50::decimal(12,2), date '2009-01-30',
                    timestamp '2009-01-30 10:20:30'),
                (87654321.50::decimal(12,2), date '2009-01-30',
                    timestamp '2009-01-30 10:20:30'),
                (87654322.50::decimal(12,2), date '2009-01-31',
                    timestamp '2009-01-31 10:20:30'),
                (null, null, null)
            ) t(encoded_number, business_day, event_time)"""
        )
        query = profile_query(
            table,
            fields,
            ("decimal", "date", "timestamp"),
            identifiers=identifiers,
        )
        row = db.execute(query.as_string()).fetchone()
        assert row is not None
        assert "87654321" not in repr(row)
        assert "2009-01-30" not in repr(row)
        profile = _profile(db, fields, identifiers)
    for column in profile["columns"]:
        assert column["classification"] == {
            "role": "identifier",
            "reason": "declared_role",
            "version": 2,
        }
        assert column["metrics"] == {"duplicate_key_count": 1, "unique_key_count": 1}
        assert "numeric_distribution" not in column
        assert "temporal_distribution" not in column


def test_numeric_distribution_preserves_decimal_precision_and_finite_counts() -> None:
    fields = ("quantity", "amount", "rate")
    with duckdb.connect() as db:
        db.execute(
            """
            create table orders(quantity integer,amount decimal(38,2),rate double);
            insert into orders values
                (-3,100000000000000000000000000000000000.01,'NaN'::double),
                (-1,100000000000000000000000000000000000.02,'inf'::double),
                (0,100000000000000000000000000000000000.03,0.1),
                (1,100000000000000000000000000000000000.04,1.25),
                (1,100000000000000000000000000000000000.05,-1.25),
                (1,100000000000000000000000000000000000.06,null),
                (1,100000000000000000000000000000000000.07,null),
                (7,100000000000000000000000000000000000.08,null),
                (null,null,null)
            """
        )
        profile = _profile(db, fields)
    quantity, amount, rate = profile["columns"]
    assert quantity["numeric_distribution"] == {
        "min": "-3",
        "p25": "-1",
        "median": "1",
        "p75": "1",
        "max": "7",
        "buckets": [
            {"upper": "-1", "count": 2},
            {"upper": "1", "count": 5},
            {"upper": "7", "count": 1},
        ],
    }
    absolute = "100000000000000000000000000000000000."
    assert amount["numeric_distribution"] == {
        "min": absolute + "01",
        "p25": absolute + "02",
        "median": absolute + "04",
        "p75": absolute + "06",
        "max": absolute + "08",
        "buckets": [
            {"upper": absolute + "02", "count": 2},
            {"upper": absolute + "04", "count": 2},
            {"upper": absolute + "06", "count": 2},
            {"upper": absolute + "08", "count": 2},
        ],
    }
    assert rate["metrics"]["non_finite_count"] == 2
    assert rate["numeric_distribution"]["buckets"] == [
        {"upper": "-1.25", "count": 1},
        {"upper": "0.1", "count": 1},
        {"upper": "1.25", "count": 1},
    ]


def test_temporal_distribution_uses_calendar_buckets_in_utc() -> None:
    fields = ("business_day", "event_at", "local_at")
    with duckdb.connect() as db:
        db.execute("set TimeZone='America/Los_Angeles'")
        db.execute(
            """
            create table orders(business_day date,event_at timestamptz,
                local_at timestamp_ns);
            insert into orders values
                ('2025-01-15','2025-01-01 00:30:05-05',
                    '2025-01-01 04:00:00.000000001'),
                ('2025-01-16','2025-01-01 00:59:05-05','2025-01-01 04:01:00'),
                ('2025-02-10','2025-01-01 01:30:05-05','2025-01-01 05:00:00'),
                ('2025-03-15','infinity','infinity'),
                ('infinity',null,null)
            """
        )
        profile = _profile(db, fields)
    business_day, event_at, local_at = profile["columns"]
    assert business_day["temporal_distribution"] == {
        "min": "2025-01-15",
        "max": "2025-03-15",
        "grain": "month",
        "buckets": [
            {"start": "2025-01-01", "count": 2},
            {"start": "2025-02-01", "count": 1},
            {"start": "2025-03-01", "count": 1},
        ],
    }
    assert event_at["temporal_distribution"] == {
        "min": "2025-01-01T05:30:05Z",
        "max": "2025-01-01T06:30:05Z",
        "grain": "hour",
        "buckets": [
            {"start": "2025-01-01T05:00:00Z", "count": 2},
            {"start": "2025-01-01T06:00:00Z", "count": 1},
        ],
    }
    assert local_at["temporal_distribution"]["min"] == ("2025-01-01T04:00:00.000000001")
    for column in profile["columns"]:
        assert column["metrics"]["non_finite_count"] == 1
        assert column["metrics"]["future_count"] == 0


def test_wide_numeric_profile_stays_within_the_default_working_memory() -> None:
    fields = tuple(f"numeric_{offset}" for offset in range(12))
    with duckdb.connect(
        config={
            "threads": 1,
            "memory_limit": "64MiB",
            "max_temp_directory_size": "0B",
            "temp_directory": "",
        }
    ) as db:
        values = duckdb.ColumnExpression("range")
        db.table_function("range", [10001]).select(
            *[
                (values + offset).cast("decimal(38, 2)").alias(field)
                for offset, field in enumerate(fields)
            ]
        ).create("orders")
        profile = _profile(db, fields)
    assert profile["sampled"]
    assert len(profile["columns"]) == len(fields)
    for column in profile["columns"]:
        assert (
            sum(bucket["count"] for bucket in column["numeric_distribution"]["buckets"])
            == ROW_LIMIT
        )


def test_profile_uses_a_fallback_when_the_string_sample_is_small() -> None:
    with duckdb.connect() as db:
        db.execute("create table orders as select 'abc' as customer_id")
        profile = _profile(db, ("customer_id",))
    assert profile["columns"][0]["classification"] == {
        "role": "text",
        "reason": "insufficient_sample",
        "version": 2,
    }


def test_declared_key_survives_bad_values_and_rejects_incompatible_roles() -> None:
    with duckdb.connect() as db:
        db.execute("create table orders as select 'duplicate' as customer_id")
        profile = _profile(db, ("customer_id",))
    column = profile["columns"][0]
    apply_declared_role(column, "identifier")
    assert column["classification"] == {
        "role": "identifier",
        "reason": "declared_role",
        "version": 2,
    }
    apply_declared_role(column, "timestamp")
    assert column["classification"]["role"] == "identifier"


def test_declared_key_counts_unique_and_repeated_keys_without_values() -> None:
    with duckdb.connect() as db:
        db.execute(
            """create table orders as select * from (
              values ('hidden-1', 41), ('hidden-1', 41), ('hidden-1', 41),
                     ('hidden-2', 42), ('hidden-2', 42),
                     ('hidden-3', 43), (null, null)
            ) t(reference, reference_number)"""
        )
        fields = ("reference", "reference_number")
        profile = _profile(db, fields, frozenset(fields))
    assert "hidden-" not in str(profile)
    for column in profile["columns"]:
        apply_declared_role(column, "identifier")
        assert column["classification"]["role"] == "identifier"
        assert column["non_null_count"] == 6
        assert column["null_count"] == 1
        assert column["distinct_count"] == 3
        assert column["metrics"]["duplicate_key_count"] == 2
        assert column["metrics"]["unique_key_count"] == 1


def test_structured_sku_counts_pattern_matches_without_leaking_values() -> None:
    with duckdb.connect() as db:
        db.execute(
            """create table orders as select
                case when i=0 then 'invalid code' else 'HIDDEN-' || i end as sku,
                'A synthetic product title with number ' || i as product_title
               from range(25) t(i)"""
        )
        profile = _profile(db, ("sku", "product_title"))
    sku, product_title = profile["columns"]
    assert sku["classification"]["role"] == "structured_text"
    assert sku["classification"]["reason"] == "code_shape"
    assert sku["metrics"]["format_match_count"] == 24
    assert product_title["classification"]["role"] == "text"
    assert product_title["metrics"]["length_33_to_128_count"] == 25
    assert "HIDDEN-" not in str(profile)
