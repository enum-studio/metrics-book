"""Aggregate a fixed number of inspected rows without returning source values."""

import re
from collections.abc import Mapping
from decimal import Decimal, InvalidOperation
from typing import NotRequired, TypedDict

from psycopg.sql import SQL, Composed, Identifier, Literal

CLASSIFIER_VERSION = 2
ROW_LIMIT = 10_000
CATEGORY_BUCKETS = 8
CATEGORY_DISTINCT_LIMIT = 20
CATEGORY_LABEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9 ./_-]{0,23}")
NUMERIC_ROLES = frozenset(("integer", "decimal", "float"))
TEMPORAL_KINDS = frozenset(("date", "timestamp", "timestamp_tz"))
NUMBER = re.compile(r"-?\d+(?:\.\d+)?(?:[Ee][+-]?\d+)?")
DATE = re.compile(r"\d{4}-\d{2}-\d{2}")
TIMESTAMP = re.compile(r"\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,9})?")
TEMPORAL_GRAINS = (
    ("hour", 6 * 3600),
    ("day", 6 * 86_400),
    ("week", 6 * 7 * 86_400),
    ("month", 6 * 28 * 86_400),
    ("quarter", 6 * 89 * 86_400),
    ("year", 6 * 365 * 86_400),
    ("decade", 6 * 10 * 365 * 86_400),
    ("century", 6 * 100 * 365 * 86_400),
)
CategoryDeclarations = Mapping[str, tuple[str, ...]]


def approved_category_labels(value: object) -> tuple[str, ...] | None:
    if (
        not isinstance(value, (list, tuple))
        or not 1 <= len(value) <= CATEGORY_BUCKETS
        or not all(
            isinstance(label, str) and CATEGORY_LABEL.fullmatch(label)
            for label in value
        )
        or len(set(value)) != len(value)
    ):
        return None
    return tuple(value)


PROFILE_ROLES = frozenset(
    {
        "boolean",
        "category",
        "text",
        "structured_text",
        "identifier",
        "integer",
        "decimal",
        "float",
        "date",
        "timestamp",
    }
)
TEXT_LENGTH_BUCKETS = {
    "length_1_to_8_count": "{length} between 1 and 8",
    "length_9_to_32_count": "{length} between 9 and 32",
    "length_33_to_128_count": "{length} between 33 and 128",
    "length_over_128_count": "{length} > 128",
}
UUID = "^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$"
EMAIL = "^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$"
CODE = "^[a-zA-Z0-9]+([-_][a-zA-Z0-9]+)+$"
KEY_FREQUENCY_MARKER = -1


class Classification(TypedDict):
    role: str
    reason: str
    version: int


class CategoryBucket(TypedDict):
    count: int
    label: NotRequired[str]


class CategoryFrequencies(TypedDict):
    buckets: list[CategoryBucket]
    other_count: int


class NumericBucket(TypedDict):
    upper: str
    count: int


class NumericDistribution(TypedDict):
    min: str
    p25: str
    median: str
    p75: str
    max: str
    buckets: list[NumericBucket]


class TemporalBucket(TypedDict):
    start: str
    count: int


class TemporalDistribution(TypedDict):
    min: str
    max: str
    grain: str
    buckets: list[TemporalBucket]


class ColumnProfile(TypedDict):
    name: str
    null_count: int
    non_null_count: int
    distinct_count: int
    classification: Classification
    metrics: dict[str, int]
    category_frequencies: NotRequired[CategoryFrequencies]
    numeric_distribution: NotRequired[NumericDistribution]
    temporal_distribution: NotRequired[TemporalDistribution]


class ModelProfile(TypedDict):
    row_count: int
    sampled: bool
    sample_limit: int
    columns: list[ColumnProfile]


def profile_types_query(table: Identifier, columns: tuple[str, ...]) -> Composed:
    fields = SQL(", ").join(
        SQL("cast(pg_typeof((select {} from {} limit 0)) as varchar)").format(
            Identifier(name), table
        )
        for name in columns
    )
    return SQL("select {}").format(fields)


def profile_kinds(value: object, size: int) -> tuple[str, ...] | None:
    if not isinstance(value, tuple | list) or len(value) != size:
        return None
    if not all(isinstance(field, str) for field in value):
        return None
    return tuple(_physical_type(field) for field in value)


def _physical_type(value: str) -> str:
    value = value.casefold()
    if value == "uuid":
        return "identifier"
    if value == "boolean":
        return "boolean"
    if value == "date":
        return "date"
    if value == "timestamp with time zone":
        return "timestamp_tz"
    if re.fullmatch(r"timestamp(?:_[a-z]+| without time zone)?", value):
        return "timestamp"
    if value in {
        "tinyint",
        "smallint",
        "integer",
        "bigint",
        "hugeint",
        "utinyint",
        "usmallint",
        "uinteger",
        "ubigint",
        "uhugeint",
    }:
        return "integer"
    if value in {"real", "float", "double", "double precision"}:
        return "float"
    if re.fullmatch(r"(?:numeric|decimal)(?:\(\d+,\s*\d+\))?", value):
        return "decimal"
    if re.fullmatch(r"(?:varchar|character varying|character|text)(?:\(\d+\))?", value):
        return "text"
    return "unknown"


def _metrics(kind: str) -> dict[str, str]:
    if kind == "boolean":
        return {"true_count": "{field} is true", "false_count": "{field} is false"}
    if kind in NUMERIC_ROLES:
        return {
            "zero_count": "{finite} and {field} = 0",
            "negative_count": "{finite} and {field} < 0",
            "positive_count": "{finite} and {field} > 0",
            "non_finite_count": "{field} is not null and not ({finite})",
        }
    if kind in TEMPORAL_KINDS:
        threshold = {
            "date": "current_date",
            "timestamp": "(current_timestamp at time zone 'UTC')",
            "timestamp_tz": "current_timestamp",
        }[kind]
        return {
            "future_count": "{finite} and {field} > " + threshold,
            "non_finite_count": "{field} is not null and not ({finite})",
        }
    if kind == "text":
        return {
            "blank_count": "{field} = ''",
            "whitespace_count": "{field} <> '' and {field} ~ {whitespace}",
            "short_count": "{length} between 1 and 8",
            "multiword_count": "position(' ' in trim({field})) > 0",
            "uuid_count": "{length} = 36 and lower({field}) ~ {uuid}",
            "email_count": "{length} between 5 and 254 and {field} ~ {email}",
            "code_count": "{is_sku} and {length} between 3 and 64 and {field} ~ {code}",
            **TEXT_LENGTH_BUCKETS,
        }
    return {}


def _finite(field: Identifier, kind: str) -> SQL | Composed:
    if kind in TEMPORAL_KINDS:
        return SQL("isfinite({})").format(field)
    if kind in {"float", "decimal"}:
        return SQL(
            "lower(cast({} as varchar)) not in "
            "('nan','inf','-inf','infinity','-infinity')"
        ).format(field)
    return SQL("true")


def _numeric_queries(
    field: Identifier, finite: SQL | Composed, index: int
) -> tuple[Composed, Composed, Composed]:
    alias = Identifier(f"numeric_{index}")
    count_alias = Identifier(f"numeric_counts_{index}")
    bounds = SQL(
        "percentile_disc(array[0.0,0.25,0.5,0.75,1.0]) within group (order by {}) "
        "filter (where {}) as {}"
    ).format(field, finite, alias)
    cuts = [SQL("bounds.{}[{}]").format(alias, Literal(cut)) for cut in range(1, 6)]
    values = [SQL("cast({} as varchar)").format(cut) for cut in cuts]
    counts = []
    for bucket, upper in enumerate(cuts[1:], start=1):
        interval = SQL("{} and {} <= {}").format(finite, field, upper)
        if bucket > 1:
            interval += SQL(" and {} > {}").format(field, cuts[bucket - 1])
        counts.append(
            SQL("cast(count(*) filter (where {}) as varchar)").format(interval)
        )
    counts_query = SQL("array[{}] as {}").format(SQL(",").join(counts), count_alias)
    distribution = SQL("array[{}] || numeric_counts.{}").format(
        SQL(",").join(values), count_alias
    )
    return bounds, counts_query, distribution


def _temporal_queries(
    field: Identifier, finite: SQL | Composed, kind: str, index: int
) -> tuple[list[Composed], Composed]:
    minimum = Identifier(f"temporal_min_{index}")
    maximum = Identifier(f"temporal_max_{index}")
    value = (
        SQL("{} at time zone 'UTC'").format(field) if kind == "timestamp_tz" else field
    )
    bounds = [
        SQL("{}({}) filter (where {}) as {}").format(
            SQL(aggregate), value, finite, name
        )
        for aggregate, name in (("min", minimum), ("max", maximum))
    ]
    span = SQL(
        "(extract(epoch from bounds.{high}) - extract(epoch from bounds.{low}))"
    ).format(high=maximum, low=minimum)
    grains = TEMPORAL_GRAINS[1:] if kind == "date" else TEMPORAL_GRAINS
    grain = SQL("case {} else 'millennium' end").format(
        SQL(" ").join(
            SQL("when {} <= {} then {}").format(span, Literal(seconds), Literal(unit))
            for unit, seconds in grains
        )
    )
    bucket = SQL("date_trunc({}, {})").format(grain, value)
    if kind == "date":
        bucket = SQL("cast({} as date)").format(bucket)
    distribution = SQL(
        "array[cast(bounds.{low} as varchar),cast(bounds.{high} as varchar),{grain}] "
        "|| array(select cast({bucket} as varchar) || '|' || cast(count(*) as varchar) "
        "from bounded where {field} is not null and {finite} "
        "group by {bucket} order by {bucket} limit 13)"
    ).format(
        low=minimum,
        high=maximum,
        grain=grain,
        bucket=bucket,
        field=field,
        finite=finite,
    )
    return bounds, distribution


def _frequency_query(
    field: Identifier,
    non_null: Identifier,
    distinct: Identifier,
    declared: tuple[str, ...] | None,
) -> Composed:
    # The child returns only approved-label indices and integer frequencies.
    # Anonymous groups are ranked by count. Tied rows have identical payloads.
    label_index = (
        SQL("case cast({} as varchar) {} else 0 end").format(
            field,
            SQL(" ").join(
                SQL("when {} then {}").format(Literal(label), Literal(index))
                for index, label in enumerate(declared, start=1)
            ),
        )
        if declared
        else SQL("0")
    )
    inferred = (
        SQL("and summary.{0} >= 20 and summary.{1} * 5 <= summary.{0}").format(
            non_null, distinct
        )
        if declared is None
        else SQL("")
    )
    return SQL(
        "case when summary.{distinct} > 0 and summary.{distinct} <= {distinct_limit} "
        "{inferred} then array(select array[ordinal::bigint,frequency] from ("
        "select {label_index} as ordinal, count(*) as frequency from bounded "
        "where {field} is not null group by {field}"
        ") grouped order by (ordinal=0), ordinal, frequency desc limit {buckets}) end"
    ).format(
        distinct=distinct,
        distinct_limit=Literal(CATEGORY_DISTINCT_LIMIT),
        inferred=inferred,
        label_index=label_index,
        field=field,
        buckets=Literal(CATEGORY_BUCKETS),
    )


def _key_name(name: str) -> bool:
    return name in {"id", "key", "uuid"} or name.endswith(("_id", "_key", "_uuid"))


def _implicit_integer_key(name: str, kind: str) -> bool:
    return kind == "integer" and _key_name(name)


def _profile_kind(name: str, kind: str, identifiers: frozenset[str]) -> str:
    if name in identifiers or _implicit_integer_key(name, kind):
        return "identifier"
    return kind


def _key_or_category_query(
    field: Identifier,
    name: str,
    kind: str,
    non_null: Identifier,
    distinct: Identifier,
    uuid_matches: Identifier,
    category: tuple[str, ...] | None,
) -> Composed | SQL:
    frequency = (
        _frequency_query(field, non_null, distinct, category)
        if kind == "text"
        or (kind in {"integer", "identifier"} and category is not None)
        else SQL("null")
    )
    if kind not in {"identifier", "integer", "text"} or category is not None:
        return frequency
    is_key: Composed | SQL
    if kind == "identifier":
        is_key = SQL("true")
    elif kind == "text":
        is_key = SQL(
            "summary.{non_null} >= 20 and (summary.{uuid_matches} * 10 "
            ">= summary.{non_null} * 9 or ({key_name} and summary.{distinct} * 10 "
            ">= summary.{non_null} * 9))"
        ).format(
            non_null=non_null,
            uuid_matches=uuid_matches,
            distinct=distinct,
            key_name=Literal(_key_name(name)),
        )
    else:
        return frequency
    # This shares the category payload slot. Category indices are nonnegative.
    return SQL(
        "case when {is_key} then array[array[{marker}::bigint, "
        "case when summary.{non_null}=summary.{distinct} then 0 else ("
        "select count(*) from (select 1 from bounded where {field} is not null "
        "group by {field} having count(*) > 1) repeated) end]] else {frequency} end"
    ).format(
        is_key=is_key,
        marker=Literal(KEY_FREQUENCY_MARKER),
        non_null=non_null,
        distinct=distinct,
        field=field,
        frequency=frequency,
    )


def profile_query(
    table: Identifier,
    columns: tuple[str, ...],
    kinds: tuple[str, ...],
    categories: CategoryDeclarations | None = None,
    identifiers: frozenset[str] = frozenset(),
    *,
    only: bool = False,
) -> Composed:
    fields = SQL(", ").join(Identifier(name) for name in columns)
    statistics = []
    frequencies = []
    distribution_bounds = []
    numeric_counts = []
    distributions: list[SQL | Composed] = []
    for index, (name, physical_kind) in enumerate(zip(columns, kinds, strict=True)):
        kind = _profile_kind(name, physical_kind, identifiers)
        field = Identifier(name)
        non_null, distinct = (
            Identifier(f"non_null_{index}"),
            Identifier(f"distinct_{index}"),
        )
        statistics.append(
            SQL("count({0}) as {1}, count(distinct {0}) as {2}").format(
                field, non_null, distinct
            )
        )
        declared = (
            categories.get(name)
            if categories is not None and name not in identifiers
            else None
        )
        uuid_matches = Identifier(f"uuid_matches_{index}")
        frequencies.append(
            _key_or_category_query(
                field,
                name,
                kind,
                non_null,
                distinct,
                uuid_matches,
                declared,
            )
        )
        finite = _finite(field, kind)
        if kind in NUMERIC_ROLES and declared is None:
            numeric_field = Identifier("bounded", name)
            numeric_bounds, counts, distribution = _numeric_queries(
                numeric_field, _finite(numeric_field, kind), index
            )
            distribution_bounds.append(numeric_bounds)
            numeric_counts.append(counts)
            distributions.append(distribution)
        elif kind in TEMPORAL_KINDS:
            bounds, distribution = _temporal_queries(field, finite, kind, index)
            distribution_bounds.extend(bounds)
            distributions.append(distribution)
        else:
            distributions.append(SQL("null"))
        for metric, predicate in _metrics(kind).items():
            condition = SQL(predicate).format(
                field=field,
                length=SQL("length({})").format(field),
                finite=finite,
                uuid=Literal(UUID),
                email=Literal(EMAIL),
                is_sku=Literal(name == "sku" or name.endswith("_sku")),
                code=Literal(CODE),
                whitespace=Literal("^[[:space:]]+$"),
            )
            statistic = SQL("count(*) filter (where {})").format(condition)
            if metric == "uuid_count":
                statistic += SQL(" as {}").format(uuid_matches)
            statistics.append(statistic)
    # The extra row determines whether the bounded input is the whole relation.
    bounds_cte = (
        SQL(", bounds as (select {} from bounded)").format(
            SQL(",").join(distribution_bounds)
        )
        if distribution_bounds
        else SQL("")
    )
    counts_cte = (
        SQL(", numeric_counts as (select {} from bounded cross join bounds)").format(
            SQL(",").join(numeric_counts)
        )
        if numeric_counts
        else SQL("")
    )
    distribution_join: SQL | Composed = SQL("")
    if distribution_bounds:
        distribution_join += SQL(" cross join bounds")
    if numeric_counts:
        distribution_join += SQL(" cross join numeric_counts")
    return SQL(
        "with inspected as materialized (select {fields} from {table} limit 10001), "
        "bounded as materialized (select * from inspected limit 10000), "
        "summary as (select count(*),{stats} from bounded){bounds_cte}{counts_cte} "
        "select (select count(*) > 10000 from inspected),summary.*,"
        "{frequencies},{distributions} from summary{distribution_join}"
    ).format(
        fields=fields,
        table=SQL("only {}").format(table) if only else table,
        stats=SQL(", ").join(statistics),
        frequencies=SQL(", ").join(frequencies),
        distributions=SQL(", ").join(distributions),
        bounds_cte=bounds_cte,
        counts_cte=counts_cte,
        distribution_join=distribution_join,
    )


def _classification(
    name: str, kind: str, size: int, distinct: int, metrics: dict[str, int]
) -> Classification:
    role = "timestamp" if kind == "timestamp_tz" else kind
    reason = "physical_type" if kind != "unknown" else "unsupported_type"
    if kind == "text":
        uuid_count = metrics.pop("uuid_count")
        email_count = metrics.pop("email_count")
        code_count = metrics.pop("code_count")
        if size < 20:
            reason = "insufficient_sample"
        elif uuid_count * 10 >= size * 9:
            role, reason = "identifier", "id_shape"
            metrics["format_match_count"] = uuid_count
        elif email_count * 10 >= size * 9:
            role, reason = "structured_text", "structured_shape"
            metrics["format_match_count"] = email_count
        elif code_count * 10 >= size * 9:
            role, reason = "structured_text", "code_shape"
            metrics["format_match_count"] = code_count
        elif _key_name(name) and distinct * 10 >= size * 9:
            role, reason = "identifier", "id_shape"
        elif distinct <= 20 and distinct * 5 <= size:
            role, reason = "category", "low_cardinality"
        else:
            reason = "text_shape"
    return {"role": role, "reason": reason, "version": CLASSIFIER_VERSION}


def _category_frequencies(
    value: object, labels: tuple[str, ...], non_null: int, distinct: int
) -> CategoryFrequencies | None:
    if not isinstance(value, (list, tuple)) or not 1 <= len(value) <= min(
        CATEGORY_BUCKETS, distinct
    ):
        return None
    buckets: list[CategoryBucket] = []
    used = 0
    named: set[int] = set()
    for bucket in value:
        if not isinstance(bucket, (list, tuple)) or len(bucket) != 2:
            return None
        ordinal, frequency = bucket
        if (
            type(ordinal) is not int
            or not 0 <= ordinal <= len(labels)
            or type(frequency) is not int
            or not 0 < frequency <= non_null
            or (ordinal > 0 and ordinal in named)
        ):
            return None
        used += frequency
        if ordinal > 0:
            named.add(ordinal)
            buckets.append({"label": labels[ordinal - 1], "count": frequency})
        else:
            buckets.append({"count": frequency})
    remainder = non_null - used
    if remainder < 0 or (remainder == 0) != (len(buckets) == distinct):
        return None
    return {"buckets": buckets, "other_count": remainder}


def _key_counts(value: object, non_null: int, distinct: int) -> dict[str, int]:
    if not isinstance(value, (tuple, list)) or len(value) != 1:
        return {}
    bucket = value[0]
    if not isinstance(bucket, (tuple, list)) or len(bucket) != 2:
        return {}
    marker, duplicates = bucket
    if (
        marker != KEY_FREQUENCY_MARKER
        or type(duplicates) is not int
        or not 0 <= duplicates <= min(distinct, non_null - distinct)
        or (duplicates == 0) != (non_null == distinct)
    ):
        return {}
    return {
        "duplicate_key_count": duplicates,
        "unique_key_count": distinct - duplicates,
    }


def _distribution_count(value: object, total: int) -> int | None:
    if (
        not isinstance(value, str)
        or not 1 <= len(value) <= len(str(ROW_LIMIT))
        or not value.isascii()
        or not value.isdecimal()
    ):
        return None
    count = int(value)
    return count if count <= total else None


def _numeric_distribution(value: object, total: int) -> NumericDistribution | None:
    if not isinstance(value, (tuple, list)) or len(value) != 9 or total <= 0:
        return None
    measures = value[:5]
    if not all(
        isinstance(measure, str) and len(measure) <= 64 and NUMBER.fullmatch(measure)
        for measure in measures
    ):
        return None
    try:
        exact = [Decimal(measure) for measure in measures]
    except InvalidOperation:
        return None
    if exact != sorted(exact):
        return None
    minimum, p25, median, p75, maximum = measures
    buckets: list[NumericBucket] = []
    for index, (upper, raw_count) in enumerate(
        zip(measures[1:], value[5:], strict=True), start=1
    ):
        count = _distribution_count(raw_count, total)
        if count is None or (count and index > 1 and exact[index] == exact[index - 1]):
            return None
        if count:
            buckets.append({"upper": upper, "count": count})
    if sum(bucket["count"] for bucket in buckets) != total:
        return None
    return {
        "min": minimum,
        "p25": p25,
        "median": median,
        "p75": p75,
        "max": maximum,
        "buckets": buckets,
    }


def _temporal_text(value: object, kind: str) -> str | None:
    if not isinstance(value, str):
        return None
    if kind == "date":
        return value if DATE.fullmatch(value) else None
    if not TIMESTAMP.fullmatch(value):
        return None
    return value.replace(" ", "T") + ("Z" if kind == "timestamp_tz" else "")


def _temporal_distribution(
    value: object, kind: str, total: int
) -> TemporalDistribution | None:
    if not isinstance(value, (list, tuple)) or not 4 <= len(value) <= 15:
        return None
    minimum = _temporal_text(value[0], kind)
    maximum = _temporal_text(value[1], kind)
    grain = value[2]
    if (
        minimum is None
        or maximum is None
        or minimum.removesuffix("Z") > maximum.removesuffix("Z")
        or not isinstance(grain, str)
        or grain not in ("millennium", *(unit for unit, _ in TEMPORAL_GRAINS))
    ):
        return None
    buckets: list[TemporalBucket] = []
    for raw_bucket in value[3:]:
        if not isinstance(raw_bucket, str):
            return None
        label, sep, raw_count = raw_bucket.partition("|")
        start = _temporal_text(label, kind)
        count = _distribution_count(raw_count, total)
        if (
            not sep
            or start is None
            or not count
            or (buckets and buckets[-1]["start"] >= start)
        ):
            return None
        buckets.append({"start": start, "count": count})
    if (
        not buckets
        or buckets[0]["start"].removesuffix("Z") > minimum.removesuffix("Z")
        or buckets[-1]["start"].removesuffix("Z") > maximum.removesuffix("Z")
        or sum(bucket["count"] for bucket in buckets) != total
    ):
        return None
    return {"min": minimum, "max": maximum, "grain": grain, "buckets": buckets}


def profile_rows(
    value: object,
    columns: tuple[str, ...],
    kinds: tuple[str, ...],
    categories: CategoryDeclarations | None = None,
    identifiers: frozenset[str] = frozenset(),
) -> ModelProfile | None:
    if len(kinds) != len(columns) or any(
        kind
        not in {
            "boolean",
            "date",
            "timestamp",
            "timestamp_tz",
            "integer",
            "float",
            "decimal",
            "text",
            "identifier",
            "unknown",
        }
        for kind in kinds
    ):
        return None
    profile_kinds = tuple(
        _profile_kind(name, kind, identifiers)
        for name, kind in zip(columns, kinds, strict=True)
    )
    expected = 2 + sum(2 + len(_metrics(kind)) for kind in profile_kinds)
    if not isinstance(value, (tuple, list)) or len(value) not in {
        expected,
        expected + len(columns),
        expected + len(columns) * 2,
    }:
        return None
    sampled, row_count, *counts = value[:expected]
    frequencies = value[expected : expected + len(columns)] or [None] * len(columns)
    distributions = value[expected + len(columns) :] or [None] * len(columns)
    if (
        not isinstance(sampled, bool)
        or type(row_count) is not int
        or not 0 <= row_count <= ROW_LIMIT
        or (sampled and row_count != ROW_LIMIT)
    ):
        return None
    measures: list[ColumnProfile] = []
    offset = 0
    for name, physical_kind, kind, frequency, distribution in zip(
        columns, kinds, profile_kinds, frequencies, distributions, strict=True
    ):
        non_null, distinct = counts[offset : offset + 2]
        if type(non_null) is not int or type(distinct) is not int:
            return None
        if not 0 <= distinct <= non_null <= row_count:
            return None
        offset += 2
        metrics: dict[str, int] = {}
        for metric in _metrics(kind):
            count = counts[offset]
            if type(count) is not int or not 0 <= count <= non_null:
                return None
            metrics[metric] = count
            offset += 1
        classification = _classification(name, kind, non_null, distinct, metrics)
        if name in identifiers:
            classification["reason"] = "declared_role"
        elif _implicit_integer_key(name, physical_kind):
            classification["reason"] = "id_shape"
        column: ColumnProfile = {
            "name": name,
            "null_count": row_count - non_null,
            "non_null_count": non_null,
            "distinct_count": distinct,
            "classification": classification,
            "metrics": metrics,
        }
        declared = (
            categories.get(name)
            if categories is not None and name not in identifiers
            else None
        )
        if classification["role"] == "category" or declared is not None:
            histogram = _category_frequencies(
                frequency, declared or (), non_null, distinct
            )
            if histogram is not None:
                column["category_frequencies"] = histogram
        finite_count = non_null - metrics.get("non_finite_count", 0)
        if classification["role"] in NUMERIC_ROLES:
            numeric = _numeric_distribution(distribution, finite_count)
            if numeric is not None:
                column["numeric_distribution"] = numeric
        elif kind in TEMPORAL_KINDS:
            temporal = _temporal_distribution(distribution, kind, finite_count)
            if temporal is not None:
                column["temporal_distribution"] = temporal
        metrics.update(_key_counts(frequency, non_null, distinct))
        measures.append(column)
    return {
        "row_count": row_count,
        "sampled": sampled,
        "sample_limit": ROW_LIMIT,
        "columns": measures,
    }


def profile_result(
    value: object,
    columns: tuple[str, ...],
    categories: CategoryDeclarations | None = None,
    identifiers: frozenset[str] = frozenset(),
) -> ModelProfile | None:
    if not isinstance(value, tuple | list):
        return None
    kinds = value[: len(columns)]
    if not all(isinstance(kind, str) for kind in kinds):
        return None
    return profile_rows(
        value[len(columns) :], columns, tuple(kinds), categories, identifiers
    )


def apply_declared_role(column: ColumnProfile, role: str) -> None:
    if role not in PROFILE_ROLES:
        return
    classification = column["classification"]
    inferred = classification["role"]
    reason = classification["reason"]
    compatible = (
        role == inferred
        or role == "identifier"
        or (
            reason
            in {
                "low_cardinality",
                "id_shape",
                "structured_shape",
                "code_shape",
                "text_shape",
                "insufficient_sample",
            }
            and role in {"category", "text", "structured_text", "identifier"}
        )
        or (inferred == "integer" and role in {"category", "identifier"})
    )
    if compatible:
        if role != inferred:
            column["metrics"].pop("format_match_count", None)
        if role not in NUMERIC_ROLES:
            column.pop("numeric_distribution", None)
        if role == "identifier":
            column.pop("temporal_distribution", None)
            column.pop("category_frequencies", None)
            column["metrics"] = {
                name: count
                for name, count in column["metrics"].items()
                if name in {"duplicate_key_count", "unique_key_count"}
            }
        column["classification"] = {
            "role": role,
            "reason": "declared_role",
            "version": CLASSIFIER_VERSION,
        }
