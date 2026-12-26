import json
import shutil
from collections.abc import Callable
from dataclasses import dataclass
from datetime import timedelta
from pathlib import Path

import duckdb
import pyarrow as pa  # type: ignore[import-untyped]
import pyarrow.parquet as pq  # type: ignore[import-untyped]
import pytest
import yaml
from dlt.common.metrics import EMPTY_DATA_WRITER_METRICS
from jobs.jobs_support import Runs
from runner_support import REPOSITORY, steps

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.project import load_project
from metrics_book_runner.context import JobContext, StepFailed
from metrics_book_runner.jobs import find_job
from metrics_book_runner.jobs import load as load_job
from metrics_book_runner.jobs.load import load_in_child, span_ms

SAMPLE_ECOMMERCE = REPOSITORY / "templates/ecommerce/sample_data/sample_ecommerce"
RAW_SCHEMA = "raw_sample_ecommerce"
RAW_SCHEMAS = (
    RAW_SCHEMA,
    "raw_probe",
    "raw_nested",
    "raw_values",
    "raw_fixture_incremental_orders",
    "raw_shop",
)
END_DATE = "2026-06-30"
RESOURCES = (
    "customers",
    "products",
    "variants",
    "orders",
    "order_lines",
    "refunds",
    "returns",
    "fulfillments",
    "ad_spend",
    "web_sessions",
    "inventory_snapshots",
    "stock_receipts",
    "complaints",
    "store_visits",
    "budget",
    "rates",
)
# The sample loads its lists as JSON columns (max_table_nesting=0), so dlt
# writes no child table for them.
JSON_LIST_TABLES = ("orders__discount_codes", "refunds__refund_lines")
PHASES = ("extract", "normalize", "load")
# docs/decisions/runner.md, "The load child's memory". At scale 0.2 on duckdb
# the three-year history peaks at 614 to 656 MiB; with the two-year one it was
# 505 to 533, and 1,805 MiB when dlt loaded by INSERT statements.
LOAD_PEAK_RSS_BOUND_AT_SCALE_0_2 = 720 * 2**20
BROKEN_SOURCE = """
import dlt


@dlt.source(name="broken")
def source():
    raise RuntimeError("the shop's API said no")
"""
# A source that reports what dlt resolved in the child that runs it.
PROBE_SOURCE = """
import dlt
from dlt.common.configuration import resolve_configuration
from dlt.common.configuration.specs import RuntimeConfiguration


@dlt.resource(name="settings", write_disposition="replace")
def settings():
    runtime = resolve_configuration(RuntimeConfiguration())
    yield {"name": "dlthub_telemetry", "value": str(runtime.dlthub_telemetry)}


@dlt.source(name="probe")
def source():
    return [settings]
"""


# A source that keeps dlt's default nesting: a list inside a record is written to
# a table of its own, which the resource's step must count.
NESTED_SOURCE = """
import dlt


@dlt.resource(name="parcels", write_disposition="replace")
def parcels():
    yield {"parcel_id": "p1", "items": [{"sku": "a"}, {"sku": "b"}]}
    yield {"parcel_id": "p2", "items": [{"sku": "c"}]}


@dlt.source(name="nested")
def source():
    return [parcels]
"""

ANSWERS_SOURCE = """
import dlt
import pyarrow as pa


@dlt.resource(name="waiting", columns={"id": {"data_type": "bigint"}})
def waiting():
    yield from ()


@dlt.resource(name="no_changes")
def no_changes():
    yield []


@dlt.resource(name="seen_before", primary_key="id")
def seen_before(at=dlt.sources.incremental("at", initial_value=5)):
    yield [{"id": 1, "at": 1}]


@dlt.resource(name="imported", write_disposition="replace")
def imported():
    hints = dlt.mark.make_hints(columns={"id": {"data_type": "bigint"}})
    yield dlt.mark.with_file_import("KEPT", "parquet", 2, hints=hints)


# RESTClient.paginate yields a list of its own kind.
class Page(list):
    pass


ID = {"id": {"data_type": "bigint"}}


def make_table():
    hints = dlt.mark.make_hints(file_format="insert_values")
    return dlt.mark.with_hints(dlt.mark.materialize_table_schema(), hints)


@dlt.resource(name="first_load", columns=ID)
def first_load():
    yield Page()
    yield make_table()


@dlt.resource(name="arrow_page")
def arrow_page():
    yield pa.table({"id": pa.array([], pa.int64())})


# dlt runs its generator in a thread and hands on a function first.
@dlt.resource(name="in_a_thread", columns=ID, parallelized=True)
def in_a_thread():
    yield []


@dlt.resource(name="only_made", columns=ID)
def only_made():
    yield make_table()


@dlt.resource(name="filtered", columns=ID)
def filtered():
    yield Page([{"id": 1}])
    yield Page()


@dlt.transformer(name="details", data_from=filtered, columns=ID)
def details(page):
    yield [row for row in page]


@dlt.source(name="answers")
def source():
    filtered.add_filter(lambda row: False)
    first_load.add_filter(lambda row: False).add_map(lambda row: row)
    return [
        waiting, no_changes, seen_before, imported,
        first_load, arrow_page, in_a_thread, only_made, filtered, details,
    ]
"""

# One source on two nights: rows on the first, an empty page on the second, when
# `renamed` has a new name for its table. Each table that two resources write has one
# that asks and one that stopped, which yields nothing or rows a filter leaves out.
TWO_NIGHTS_SOURCE = """
from enum import Enum

import dlt

FIRST = True


class Tables(str, Enum):
    PLANS = "plans"
    TAXES = "taxes"


@dlt.resource(name="one_table")
def one_table():
    yield [{"id": 1, "items": [{"sku": "a"}]}] if FIRST else []


@dlt.resource(name="two_tables")
def two_tables():
    if FIRST:
        yield dlt.mark.with_table_name({"id": 1}, "prices")
        yield dlt.mark.with_table_name({"id": 1}, "holidays")
    else:
        yield []


@dlt.resource(
    name="renamed",
    table_name="old_name" if FIRST else "new_name",
    columns={"id": {"data_type": "bigint"}},
)
def renamed():
    yield [{"id": 1}] if FIRST else []


def asks(name, **hints):
    def pages():
        yield [{"id": 1}] if FIRST else []

    return dlt.resource(pages, name=name, **hints)


def stopped(name, **hints):
    def pages():
        if FIRST:
            yield [{"id": 2}]

    return dlt.resource(pages, name=name, **hints)


@dlt.resource(name="by_item")
def by_item():
    yield dlt.mark.with_table_name([{"id": 2}], "targets")
    goals = dlt.mark.make_hints(table_name="goals")
    yield dlt.mark.with_hints([{"id": 2}], goals, create_table_variant=True)


# The hints of its item take the place of the table name it declares.
@dlt.resource(name="rates_b", table_name="rates")
def rates_b():
    if FIRST:
        yield [{"id": 2}]
    else:
        fees = dlt.mark.make_hints(table_name="fees")
        yield dlt.mark.with_hints([{"id": 2}], fees)


@dlt.resource(name="taxes_b")
def taxes_b():
    yield dlt.mark.with_table_name([{"id": 2}], Tables.TAXES)


@dlt.source(name="nights")
def source():
    left_out = stopped("left_out", table_name="budgets")
    left_out.selected = False
    return [
        one_table, two_tables, renamed,
        asks("replaced", write_disposition="replace"),
        asks("orders_a", table_name="orders"),
        stopped("orders_b", table_name="orders"),
        stopped("returns_b", table_name="Returns"),
        asks("returns_a", table_name="returns"),
        left_out, asks("budgets"),
        by_item.add_filter(lambda row: FIRST), asks("targets"), asks("goals"),
        rates_b, asks("rates_a", table_name="rates"),
        stopped("plans_b", table_name=Tables.PLANS), asks("plans"),
        taxes_b.add_filter(lambda row: FIRST), asks("taxes"),
    ]
"""

# A function names the tables of one resource, which sends nothing tonight.
NAMED_BY_ROW_SOURCE = """
import dlt


@dlt.resource(name="prices", columns={"id": {"data_type": "bigint"}})
def prices():
    yield []


@dlt.resource(name="events", table_name=lambda row: row["type"])
def events():
    yield from ()


@dlt.source(name="by_row")
def source():
    return [prices, events]
"""

# The same function comes with an item, and has no hash.
NAMED_BY_HINTED_FUNCTION_SOURCE = NAMED_BY_ROW_SOURCE.replace(
    """@dlt.resource(name="events", table_name=lambda row: row["type"])
def events():
    yield from ()
""",
    """@dataclass
class ByType:
    column: str

    def __call__(self, row):
        return row[self.column]


@dlt.resource(name="events")
def events():
    hints = dlt.mark.make_hints(table_name=ByType("type"))
    yield dlt.mark.with_hints({"type": "visits"}, hints)
""",
).replace("import dlt", "from dataclasses import dataclass\n\nimport dlt")

# Values plain JSON cannot hold, or that simplejson refuses or writes unlike
# orjson, which wrote these tables before it left the lock.
VALUES_SOURCE = """
from datetime import date
from uuid import UUID

import dlt
import pyarrow as pa

NAN = float("nan")
KEY = UUID(int=5)


@dlt.resource(name="readings", write_disposition="replace")
def readings():
    day = {date(2026, 1, 2): [1, NAN]}
    yield [
        {"id": KEY, "rate": 1.5e-5, "body": {"days": day, "key": KEY, "low": 1e-7}},
        {"id": UUID(int=6), "rate": NAN},
        {"id": UUID(int=7), "rate": float("inf")},
    ]


@dlt.resource(name="columnar", write_disposition="replace")
def columnar():
    nested = [[{"a": NAN, "b": 1.5}], [{"a": 2.5, "b": float("inf")}]]
    yield pa.table({"id": [1, 2], "body": nested})


@dlt.resource(name="events", columns={"body": {"data_type": "json"}})
def events():
    yield [{"id": 1, "body": '{"n":1e999}'}, {"id": 2, "body": '{"n":1.5}'}]


@dlt.source(name="values", max_table_nesting=0)
def source():
    return [readings, columnar, events]
"""

# A source whose rows, and whether it fails, are in a file beside it. No column
# is declared, as in most sources.
SHOP_SOURCE = """
import json
from pathlib import Path

import dlt

SAYS = json.loads((Path(__file__).parent / "says.json").read_text())


def rows():
    yield from SAYS["rows"]
    if SAYS["fails"]:
        raise RuntimeError("the shop's API said no")


@dlt.source(name="shop")
def source():
    return [
        dlt.resource(rows, name="stock", write_disposition="replace"),
        dlt.resource(rows, name="events", write_disposition="append"),
        dlt.resource(
            rows, name="orders", write_disposition="merge", primary_key="id"
        ),
        dlt.resource([], name="gifts", write_disposition="replace"),
    ]
"""
SHOP_ROWS = [
    {"id": 1, "name": "tea", "labels": [{"label": "a"}, {"label": "b"}]},
    {"id": 2, "name": "cup", "labels": []},
]


@dataclass(frozen=True)
class Target:
    """A warehouse the load job writes to, and a way to read what it wrote."""

    type: str
    settings: dict[str, object]
    query: Callable[[str], list[tuple[object, ...]]]


@pytest.fixture
def duckdb_target(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Target:
    path = tmp_path / "build" / "build.duckdb"
    path.parent.mkdir(exist_ok=True)
    marts = tmp_path / "marts"
    marts.mkdir(exist_ok=True)
    monkeypatch.setenv("MARTS_URI", marts.as_uri())

    def query(sql: str) -> list[tuple[object, ...]]:
        with duckdb.connect(str(path), read_only=True) as connection:
            return connection.execute(sql).fetchall()

    return Target("duckdb", {"path": str(path)}, query)


@pytest.fixture
def target(built_runs: Runs, duckdb_target: Target) -> Target:
    """The load's target, with an earlier run built in it."""
    return duckdb_target


@pytest.fixture
def home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """The home directory every child inherits, where dlt keeps its pipelines'
    working files unless told otherwise."""
    path = tmp_path / "home"
    path.mkdir()
    monkeypatch.setenv("HOME", str(path))
    return path


def use_warehouse(context: JobContext, target: Target) -> JobContext:
    """The context with the project's stack.yml naming the target warehouse."""
    stack_file = context.project.root / "stack.yml"
    stack = yaml.safe_load(stack_file.read_text())
    stack["warehouse"] = {"type": target.type, "settings": target.settings}
    stack_file.write_text(yaml.safe_dump(stack, sort_keys=False))
    # No warehouse passed: it loads from stack.yml, as the runner's does.
    return JobContext(
        connection=context.connection,
        run_id=context.run_id,
        project=load_project(context.project.root),
        git_sha=context.git_sha,
        args=context.args,
        secret_values=context.secret_values,
    )


@pytest.fixture
def loader(
    built_runs: Runs,
    target: Target,
    home: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> JobContext:
    """The context on the target warehouse, with the sample source set to a small,
    fixed history through its environment."""
    monkeypatch.setenv("SOURCES__SAMPLE_ECOMMERCE__SCALE", "0.05")
    monkeypatch.setenv("SOURCES__SAMPLE_ECOMMERCE__END_DATE", END_DATE)
    # Not set here: the job itself must turn telemetry off for its children.
    monkeypatch.delenv("RUNTIME__DLTHUB_TELEMETRY", raising=False)
    return use_warehouse(built_runs.start("load"), target)


def copy_sample_ecommerce(project_root: Path) -> None:
    shutil.copytree(
        SAMPLE_ECOMMERCE,
        project_root / "pipelines" / "sample_ecommerce",
        ignore=shutil.ignore_patterns("__pycache__"),
    )


def write_package(project_root: Path, name: str, source: str) -> None:
    package = project_root / "pipelines" / name
    package.mkdir(parents=True)
    (package / "__init__.py").write_text(source)


def load(context: JobContext) -> None:
    find_job("load", context.project.root)(context)


def test_unchanged_incremental_load_records_zero_rows(
    loader: JobContext,
    target: Target,
) -> None:
    shutil.copytree(
        Path(__file__).parent / "fixtures/pipelines/fixture_incremental_orders",
        loader.project.root / "pipelines/fixture_incremental_orders",
    )
    load(loader)
    assert steps(loader)[-1]["rows"] == 2
    load(loader)
    pipeline, resource = steps(loader)[-2:]
    assert pipeline["status"] == resource["status"] == "passed"
    assert resource["rows"] == 0
    assert resource["wall_ms"] == 0
    assert isinstance(resource["detail"], dict)
    assert [resource["detail"][f"{phase}_ms"] for phase in PHASES] == [0, 0, 0]
    assert pipeline["started_at"] <= resource["started_at"]
    assert resource["started_at"] <= pipeline["started_at"] + timedelta(
        milliseconds=pipeline["wall_ms"]
    )
    assert target.query(
        "select count(*) from raw_fixture_incremental_orders.orders"
    ) == [(2,)]


@pytest.mark.parametrize(
    ("real", "expected"),
    [
        ([], 0),
        ([(10.125, 10.625)], 500),
        ([(11.0, 12.5), (10.125, 10.625)], 2375),
        ([(5e9, 5e9 + 0.125)], 125),
        ([(0.0, 5e9)], 5_000_000_000_000),
    ],
)
def test_span_ignores_only_the_empty_writer(
    real: list[tuple[float, float]], expected: int
) -> None:
    empty = EMPTY_DATA_WRITER_METRICS
    assert span_ms(real) == expected
    assert span_ms([(empty.created, empty.last_modified), *real]) == expected


def test_every_pipeline_loads_with_one_step_per_resource(
    loader: JobContext, target: Target, home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("SOURCES__SAMPLE_ECOMMERCE__SCALE", "0.2")
    copy_sample_ecommerce(loader.project.root)

    load(loader)

    recorded = steps(loader)
    pipelines = [step for step in recorded if step["kind"] == "dlt_pipeline"]
    resources = {
        str(step["name"]): step for step in recorded if step["kind"] == "dlt_resource"
    }
    assert [step["name"] for step in pipelines] == [
        "sample_ecommerce",
    ]
    assert pipelines[0]["status"] == "passed"
    assert set(resources) == {f"sample_ecommerce.{name}" for name in RESOURCES}
    tables = {
        table
        for (table,) in target.query(
            "select table_name from information_schema.tables"
            f" where table_schema = '{RAW_SCHEMA}'"
        )
    }
    assert tables >= set(RESOURCES)
    assert not tables & set(JSON_LIST_TABLES)
    for name in RESOURCES:
        step = resources[f"sample_ecommerce.{name}"]
        (loaded,) = target.query(f"select count(*) from {RAW_SCHEMA}.{name}")[0]
        assert step["status"] == "passed"
        assert isinstance(step["rows"], int)
        assert step["rows"] > 0
        # A first load into an empty schema: the rows sent are the rows kept.
        assert step["rows"] == loaded, name
        assert isinstance(step["wall_ms"], int)
        assert step["wall_ms"] > 0
        assert step["started_at"] >= pipelines[0]["started_at"]
    snapshots = resources["sample_ecommerce.inventory_snapshots"]
    assert isinstance(snapshots["detail"], dict)
    # The biggest table, so every phase took long enough to measure.
    phases = [snapshots["detail"][f"{phase}_ms"] for phase in PHASES]
    assert all(milliseconds > 0 for milliseconds in phases)
    assert snapshots["wall_ms"] == sum(phases)
    # The container has no home to keep dlt's working files in: they go to
    # DLT_DATA_DIR, not to the home directory the child inherits.
    assert not (home / ".dlt" / "pipelines").exists()
    peak = pipelines[0]["peak_rss_bytes"]
    assert isinstance(peak, int)
    assert peak < LOAD_PEAK_RSS_BOUND_AT_SCALE_0_2, f"{peak / 2**20:.0f} MiB"


@pytest.mark.parametrize("layout", ["absent", "empty", "without_packages"])
def test_a_project_with_no_pipeline_packages_loads_nothing(
    loader: JobContext, layout: str
) -> None:
    pipelines = loader.project.root / "pipelines"
    if layout != "absent":
        pipelines.mkdir()
    if layout == "without_packages":
        (pipelines / "README.md").write_text("Notes on the sources.\n")
        (pipelines / "notes").mkdir()

    load(loader)

    assert steps(loader) == []


def refuses_feed_tables(*_: object) -> None:
    pytest.fail("a load of named sources made a table for a feed")


def test_a_load_of_named_sources_leaves_the_others_as_they_were(
    loader: JobContext, target: Target, monkeypatch: pytest.MonkeyPatch
) -> None:
    # An app with feeds: a table of a feed is a matter of a load of every source.
    monkeypatch.setattr(load_job, "apps_with_feeds", lambda root: ("an app",))
    monkeypatch.setattr(load_job, "ensure_feed_tables", refuses_feed_tables)
    write_package(loader.project.root, "broken", BROKEN_SOURCE)
    shop_says(loader, SHOP_ROWS)
    loader.args = {"sources": ["shop"]}

    # The source that would fail is not asked, nor are its settings read.
    (loader.project.root / "pipelines/broken/pipeline.yml").write_text("no: such\n")
    load(loader)

    recorded = steps(loader)
    assert [(s["name"], s["detail"]) for s in recorded[:2]] == [
        ("load_asked", {"sources": ["shop"]}),
        ("load_started", {"sources": ["shop"], "part": True}),
    ]
    assert [s["name"] for s in recorded if s["kind"] == "dlt_pipeline"] == ["shop"]
    assert target.query("select count(*) from raw_shop.stock")[0][0] > 0


@pytest.mark.parametrize(
    ("sources", "found"),
    [
        (["shop", "shpo"], "no source 'shpo'"),
        (["records"], "no source 'records'"),
        ([], "not a list of sources"),
        ("shop", "not a list of sources"),
        ({"shop": 1}, "not a list of sources"),
        ([["shop"]], "no source ['shop']"),
    ],
)
def test_a_load_refuses_sources_it_does_not_have_before_it_begins(
    loader: JobContext, sources: object, found: str
) -> None:
    shop_says(loader, SHOP_ROWS)
    loader.args = {"sources": sources}

    with pytest.raises(RefusalError) as refused:
        load(loader)

    refusal = refused.value.refusals[0]
    assert (refusal.code, refusal.field) == (codes.LOAD_SOURCES_INVALID, "args.sources")
    assert refusal.value == found
    assert "shop" in refusal.suggestion
    # It says which sources failed to load, and nothing began.
    assert [step["name"] for step in steps(loader)] == ["load_asked"]


def test_a_failing_pipeline_fails_the_job_after_recording_its_step(
    loader: JobContext,
) -> None:
    write_package(loader.project.root, "broken", BROKEN_SOURCE)
    copy_sample_ecommerce(loader.project.root)

    with pytest.raises(StepFailed, match="step broken exited"):
        load(loader)

    # Packages run in name order, and the job stops at the first failure. That
    # it began is on record first, whatever it leaves behind.
    started, failed = steps(loader)
    assert (started["name"], started["kind"]) == ("load_started", "ops")
    assert started["detail"] == {"sources": ["broken", "sample_ecommerce"]}
    assert failed["name"] == "broken"
    assert failed["kind"] == "dlt_pipeline"
    assert failed["status"] == "failed"
    assert "the shop's API said no" in str(failed["log_tail"])


def test_a_frozen_source_that_brings_rows_again_says_so(
    loader: JobContext, target: Target, capfd: pytest.CaptureFixture[str]
) -> None:
    write_package(loader.project.root, "nested", NESTED_SOURCE)
    settings = loader.project.root / "pipelines/nested/pipeline.yml"
    settings.write_text("frozen: One-time copy of the old parcels.\n")

    def marked() -> list[object]:
        return [
            step["detail"].get("frozen_source_loaded")
            for step in steps(loader)
            if step["name"] == "nested.parcels" and isinstance(step["detail"], dict)
        ]

    # The first rows are the copy itself.
    load(loader)
    assert marked() == [None]
    assert "frozen_source_loaded" not in capfd.readouterr().err
    load(loader)
    assert marked() == [None, True]
    said = capfd.readouterr().err
    assert "mbr: pipelines.frozen_source_loaded: nested.parcels" in said
    assert "pipelines/nested/pipeline.yml" in said


def test_a_resource_says_whether_its_source_answered(
    loader: JobContext, target: Target, tmp_path: Path
) -> None:
    file = tmp_path / "kept.parquet"
    pq.write_table(pa.table({"id": [1, 2]}), file)
    write_package(
        loader.project.root, "answers", ANSWERS_SOURCE.replace("KEPT", str(file))
    )

    load(loader)

    found = {
        str(step["name"]).removeprefix("answers."): (
            step["rows"],
            step["detail"]["answered"],
            step["detail"]["nothing_new"],
        )
        for step in steps(loader)
        if step["kind"] == "dlt_resource" and isinstance(step["detail"], dict)
    }
    assert found == {
        # Waits for its login: it asked nobody.
        "waiting": (0, False, False),
        # Asked for changes and got an empty page. No table is known yet.
        "no_changes": (0, True, False),
        # Got rows it had already: an old file does the same.
        "seen_before": (0, True, False),
        # A file dlt imports carries no item, and its rows still arrive.
        "imported": (2, True, False),
        # A table that never had a row, and a filter that had none to leave out.
        "first_load": (0, True, True),
        "arrow_page": (0, True, True),
        "in_a_thread": (0, True, True),
        # Made its table and asked nobody.
        "only_made": (0, True, False),
        # A filter of the source's own left out the rows before the empty page,
        # which is all a transformer behind it sees.
        "filtered": (0, True, False),
        "details": (0, True, False),
    }
    assert target.query("select count(*) from raw_answers.imported") == [(2,)]


def test_an_empty_page_vouches_for_the_only_table_of_its_resource(
    loader: JobContext, target: Target
) -> None:
    write_package(loader.project.root, "nights", TWO_NIGHTS_SOURCE)
    load(loader)
    module = loader.project.root / "pipelines/nights/__init__.py"
    module.write_text(TWO_NIGHTS_SOURCE.replace("FIRST = True", "FIRST = False"))
    load(loader)

    found: dict[str, list[tuple[object, object]]] = {}
    for step in steps(loader):
        if step["kind"] == "dlt_resource" and isinstance(step["detail"], dict):
            name = str(step["name"]).removeprefix("nights.")
            detail = step["detail"]
            found.setdefault(name, []).append(
                (sorted(detail["tables"]), detail["nothing_new"])
            )
    first, second = (
        {name: seen[night] for name, seen in found.items()} for night in (0, 1)
    )
    assert not any(nothing_new for _, nothing_new in first.values())
    assert second == {
        "one_table": (["one_table", "one_table__items"], True),
        # The page does not say which of the two was asked for.
        "two_tables": (["holidays", "prices"], False),
        # Nobody asked for the old one, which dlt keeps in its schema.
        "renamed": (["new_name", "old_name"], False),
        # The empty page took its rows away, so the last ones are not still there.
        "replaced": (["replaced"], False),
        # Another resource of the source writes the table too, before it or after it,
        # and that one stopped, was left out of the load or named the table by item.
        "orders_a": (["orders"], False),
        "orders_b": ([], False),
        "returns_a": (["returns"], False),
        "returns_b": ([], False),
        "budgets": (["budgets"], False),
        "targets": (["targets"], False),
        "goals": (["goals"], False),
        "by_item": ([], False),
        "rates_a": (["rates"], False),
        "rates_b": (["fees"], False),
        # Its name is a member of an enum, whose text is what dlt reads.
        "plans": (["plans"], False),
        "plans_b": ([], False),
        "taxes": (["taxes"], False),
        "taxes_b": ([], False),
    }
    assert target.query("select count(*) from raw_nights.replaced") == [(0,)]


@pytest.mark.parametrize(
    "source", [NAMED_BY_ROW_SOURCE, NAMED_BY_HINTED_FUNCTION_SOURCE]
)
def test_an_empty_page_vouches_for_nothing_beside_tables_a_function_names(
    loader: JobContext, target: Target, source: str
) -> None:
    write_package(loader.project.root, "by_row", source)

    load(loader)

    (prices,) = [step for step in steps(loader) if step["name"] == "by_row.prices"]
    assert isinstance(prices["detail"], dict)
    assert prices["detail"]["tables"] == {"prices": 0}
    assert prices["detail"]["nothing_new"] is False


def test_an_imported_file_that_holds_a_dropped_column_stops_the_load(
    loader: JobContext, target: Target, tmp_path: Path
) -> None:
    # The whole load, with every step it adds: one in front of the column maps
    # could hide the file from the check.
    file = tmp_path / "kept.parquet"
    pq.write_table(pa.table({"id": [1, 2], "notes": ["a", "b"]}), file)
    write_package(
        loader.project.root, "answers", ANSWERS_SOURCE.replace("KEPT", str(file))
    )
    (loader.project.root / "pipelines/answers/pipeline.yml").write_text(
        "resources:\n  imported:\n    drop: [notes]\n"
    )

    with pytest.raises(StepFailed):
        load(loader)

    (pipeline,) = [step for step in steps(loader) if step["name"] == "answers"]
    assert pipeline["status"] == "failed"
    assert codes.PIPELINES_COLUMN_CONFLICT in json.dumps(pipeline, default=str)
    assert not target.query(
        "select 1 from information_schema.tables"
        " where table_schema = 'raw_answers' and table_name = 'imported'"
    )


def test_a_resource_step_counts_the_rows_of_its_child_tables(
    loader: JobContext, target: Target
) -> None:
    write_package(loader.project.root, "nested", NESTED_SOURCE)

    load(loader)

    (parcels,) = [step for step in steps(loader) if step["name"] == "nested.parcels"]
    assert isinstance(parcels["detail"], dict)
    assert parcels["detail"]["tables"] == {"parcels": 2, "parcels__items": 3}
    assert target.query("select count(*) from raw_nested.parcels__items") == [(3,)]


def shop_says(
    context: JobContext, rows: list[dict[str, object]], *, fails: bool = False
) -> None:
    package = context.project.root / "pipelines/shop"
    if not package.exists():
        write_package(context.project.root, "shop", SHOP_SOURCE)
    (package / "says.json").write_text(json.dumps({"rows": rows, "fails": fails}))


def shop_counts(target: Target) -> dict[str, object]:
    tables = ("stock", "stock__labels", "events", "orders")
    return {
        table: target.query(f"select count(*) from raw_shop.{table}")[0][0]
        for table in tables
    }


def shop_columns(target: Target) -> list[tuple[object, ...]]:
    return target.query(
        "select table_name, column_name, data_type from information_schema.columns"
        " where table_schema = 'raw_shop' order by table_name, column_name"
    )


def test_a_replaced_table_whose_source_has_no_rows_is_emptied_and_keeps_its_columns(
    loader: JobContext, target: Target
) -> None:
    shop_says(loader, SHOP_ROWS)
    load(loader)
    assert shop_counts(target) == {
        "stock": 2,
        "stock__labels": 2,
        "events": 2,
        "orders": 2,
    }
    columns = shop_columns(target)

    # Twice: an emptied table stays empty until a row comes back.
    for _ in range(2):
        shop_says(loader, [])
        load(loader)
        stock = next(s for s in reversed(steps(loader)) if s["name"] == "shop.stock")
        assert (stock["status"], stock["rows"]) == ("passed", 0)
        assert shop_counts(target) == {
            "stock": 0,
            "stock__labels": 0,
            "events": 2,
            "orders": 2,
        }
        assert shop_columns(target) == columns
    # A table that never had a row is not made.
    assert "gifts" not in {table for table, _, _ in columns}

    shop_says(loader, SHOP_ROWS[:1])
    load(loader)
    assert target.query("select id, name from raw_shop.stock") == [(1, "tea")]
    assert shop_counts(target)["events"] == 3
    assert shop_columns(target) == columns


@pytest.mark.parametrize("rows", [[], SHOP_ROWS[:1]], ids=["at once", "after a row"])
def test_a_source_that_fails_fails_the_load_and_empties_no_table(
    loader: JobContext, target: Target, rows: list[dict[str, object]]
) -> None:
    shop_says(loader, SHOP_ROWS)
    load(loader)
    loaded = shop_counts(target)

    shop_says(loader, rows, fails=True)
    with pytest.raises(StepFailed, match="step shop exited"):
        load(loader)

    failed = steps(loader)[-1]
    assert (failed["name"], failed["status"]) == ("shop", "failed")
    assert "the shop's API said no" in str(failed["log_tail"])
    assert shop_counts(target) == loaded


def test_the_child_runs_with_dlt_telemetry_off(
    loader: JobContext, target: Target
) -> None:
    write_package(loader.project.root, "probe", PROBE_SOURCE)

    load(loader)

    assert target.query("select name, value from raw_probe.settings") == [
        ("dlthub_telemetry", "False")
    ]


def test_values_json_cannot_hold_load_as_null_and_text(
    loader: JobContext, target: Target
) -> None:
    write_package(loader.project.root, "values", VALUES_SOURCE)

    load(loader)

    rows = target.query(
        "select id, rate, cast(body as varchar) from raw_values.readings order by id"
    )
    key = "00000000-0000-0000-0000-00000000000"
    body = {"days": {"2026-01-02": [1, None]}, "key": f"{key}5", "low": 1e-7}
    assert [row[:2] for row in rows] == [
        (f"{key}5", 1.5e-5),
        (f"{key}6", None),
        (f"{key}7", None),
    ]
    assert json.loads(str(rows[0][2])) == body
    nested = target.query(
        "select cast(body as varchar) from raw_values.columnar order by id"
    )
    assert [json.loads(str(row[0])) for row in nested] == [
        [{"a": None, "b": 1.5}],
        [{"a": 2.5, "b": None}],
    ]
    texts = "select body is null, body__v_text from raw_values.events order by id"
    assert target.query(texts) == [(True, '{"n":1e999}'), (False, None)]


def test_a_records_load_that_names_no_type_is_refused(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="--records-type"):
        load_in_child(
            "records", tmp_path, tmp_path / "records.json", tmp_path / "inputs"
        )
