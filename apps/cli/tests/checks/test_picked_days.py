"""How a filter gets to the rows a metric adds up, read from anfra's SQL."""

import pytest

from metrics_book.checks.picked_days import only_picks_days

DATES = {"dates.day", "leads.day", "members.day"}
LEADS = 'marts.leads "leads" INNER JOIN marts.dates "dates" ON leads.day = dates.day'
BY_DAY = (
    'WITH "t1" AS (SELECT "dates"."day" AS "dates->day" FROM marts.leads "leads" '
    'INNER JOIN marts.dates "dates" ON "leads"."day" = "dates"."day" '
    'INNER JOIN marts.members "members" ON "dates"."day" = "members"."day" '
    'WHERE "members"."plan" {test} GROUP BY 1)'
)
JOINED = f'FROM {LEADS} INNER JOIN "t1" ON "dates"."day" = "t1"."dates->day"'
KEY = (
    'WITH "t1" AS (SELECT "leads"."venue" AS "v" FROM marts.leads "leads" '
    'INNER JOIN marts.tags "tags" ON "leads"."venue" = "tags"."venue" '
    'WHERE "tags"."tag" {test} GROUP BY 1)'
)
COUNTED = 'SELECT COUNT("leads"."id") AS "n"'


def picked(sql: str, field: str = "members.plan") -> bool:
    unset, given = (
        sql.replace("{test}", f"{test} CAST ( NULL AS text )") for test in ("=", "<>")
    )
    assert unset != given
    return only_picks_days(unset, given, field, DATES)


@pytest.mark.parametrize(
    ("sql", "days"),
    [
        # The rows are everyone's on the days someone had the plan.
        (f"{BY_DAY} {COUNTED} {JOINED}", True),
        # The same through a second CTE built from those days.
        (
            f'{BY_DAY}, "t2" AS (SELECT "leads"."venue" AS "v" {JOINED} GROUP BY 1) '
            f'{COUNTED} FROM marts.leads "leads" '
            'INNER JOIN "t2" ON "leads"."venue" = "t2"."v"',
            True,
        ),
        # The filter is on the rows themselves.
        (f'{COUNTED} FROM {LEADS} WHERE "leads"."plan" {{test}}', False),
        # Another key than a day: the leads of the venues with the tag.
        (
            f'{KEY} {COUNTED} FROM marts.leads "leads" '
            'INNER JOIN "t1" ON "leads"."venue" = "t1"."v"',
            False,
        ),
        # One part follows the filter: a rate over the days it covers.
        (
            f'{BY_DAY}, "t2" AS (SELECT SUM("members"."n") AS "s" '
            'FROM marts.members "members" WHERE "members"."plan" {test}), '
            f'"t3" AS ({COUNTED} {JOINED}) SELECT "t3"."n" / "t2"."s" AS "rate" '
            'FROM "t2" CROSS JOIN "t3"',
            False,
        ),
        # The last day of the filtered rows, of their own table.
        (
            'WITH "t1" AS (SELECT MAX("members"."day") AS "last" '
            'FROM marts.members "members" WHERE "members"."plan" {test}) '
            'SELECT COUNT("members"."id") AS "n" FROM marts.members "members" '
            'INNER JOIN "t1" ON "members"."day" = "t1"."last"',
            False,
        ),
    ],
)
def test_only_days_reach_the_rows(sql: str, days: bool) -> None:
    assert picked(sql) is days


def test_a_filter_on_a_date_or_an_unreadable_query_is_left_alone() -> None:
    sql = f"{BY_DAY} {COUNTED} {JOINED}"
    assert not picked(sql, "members.day")
    assert not only_picks_days("SELECT (", "SELECT )", "members.plan", DATES)
