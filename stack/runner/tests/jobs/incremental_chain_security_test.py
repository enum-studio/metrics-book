"""A shop's incremental models through every kind of run they meet, read as its
people read them.

On 15 December 2026 a project's large models became incremental. The rebuild
passed and so did the run after it, the rows were right, and most pages showed
no numbers: the second run had locked the columns. Only a person's query showed
it. So this runs one project on the DuckDB warehouse through real chains in a
row, and after each one asks the real api, Cerbos and anfra what two people
see."""

import itertools
import json
import os
import re
import shutil
from collections import defaultdict
from collections.abc import Iterable, Iterator
from dataclasses import dataclass, replace
from decimal import Decimal
from pathlib import Path
from typing import Any

import duckdb
import httpx
import psycopg
import pytest
import testkit
import yaml
from runner_support import GIT_SHA
from testkit import anfra
from testkit import api as testkit_api
from testkit.api import Api
from testkit.cache import CHECKOUT
from testkit.cerbos import Cerbos
from testkit.postgres import Database, container_name, docker, start_database

from metrics_book.output import codes
from metrics_book.project import Project, load_project
from metrics_book.semantic_source import prepare_serving_source
from metrics_book_runner import disk_floor
from metrics_book_runner.cli import execute
from metrics_book_runner.report import Outcome
from metrics_book_runner.warehouses import load_warehouse, raw_lake, raw_lake_step
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

FIXTURE = Path(__file__).parent / "fixtures" / "incremental_chain"
MART = "fct_customer_days"
ANALYST, VIEWER = "analyst@metrics-book.test", "viewer@metrics-book.test"
PEOPLE = {ANALYST: ["viewer", "pii_reader", "cost_reader"], VIEWER: ["viewer"]}
LIMITS = itertools.count(200)
HASH = re.compile(r"h_[0-9a-f]{16}")
FIELDS = (
    "order_date",
    "customer_id",
    "customer_email",
    "city",
    "number_of_lines",
    "net_sales_eur",
    "cost_eur",
)
# The column a later step adds. The api and anfra know it from the start, where a
# deployment would start new ones with the change.
RETURNS = """\
  dimension number_of_returns {
    label: 'Number of returns'
    type: 'number'
    definition: @sql {{ #SOURCE.number_of_returns }};;
  }
"""


@dataclass(frozen=True)
class Line:
    """One order line as the shop holds it now."""

    id: str
    day: str
    customer: str
    net_sales: str
    cost: str
    loaded: str
    city: str = "Aarhus"
    # Sold at the till, whose lines a pipeline of its own loads.
    till: bool = False

    @property
    def email(self) -> str:
        return f"{self.customer}@example.com"


# What a person reads of one customer day, in the query's column order.
Row = tuple[Any, ...]


def clean_build(lines: Iterable[Line], *, returns: bool = False) -> list[Row]:
    """The mart a build from nothing makes of lines: worked out here, apart from
    the SQL. With returns, as the changed SQL has it: a negative amount is a
    return, counted on its own and left out of net sales."""
    days: dict[tuple[str, str], list[Line]] = defaultdict(list)
    for line in lines:
        days[line.day, line.customer].append(line)
    rows = []
    for (day, customer), held in sorted(days.items()):
        amounts = [Decimal(line.net_sales) for line in held]
        kept = [amount for amount in amounts if amount >= 0 or not returns]
        rows.append(
            (
                day,
                customer,
                held[0].email,
                max(line.city for line in held),
                len(held),
                sum(kept, Decimal(0)),
                sum((Decimal(line.cost) for line in held), Decimal(0)),
                *([len(amounts) - len(kept)] if returns else []),
            )
        )
    return rows


class Shop:
    """The project, what its source holds, and its chains."""

    def __init__(self, root: Path, build: Path) -> None:
        testkit.project(root, "shop")
        # The evaluator is mb check's, and dbt deps needs the network.
        for name in ("packages.yml", "package-lock.yml"):
            (root / "transform" / name).unlink()
        shutil.rmtree(root / "transform/seeds")
        shutil.copytree(FIXTURE, root, dirs_exist_ok=True)
        stack = (root / "stack.yml").read_text()
        for old, new in (
            ("settings: {}", f"settings: {{path: {build}}}"),
            ("provider: sops", "provider: env"),
        ):
            assert old in stack, old
            stack = stack.replace(old, new)
        (root / "stack.yml").write_text(stack)
        self.root, self.build = root, build
        self.lines: dict[str, Line] = {}
        self.commits = 0

    def holds(self, *lines: Line) -> None:
        """The source now holds lines, each in place of an earlier one of its id."""
        self.lines |= {line.id: line for line in lines}
        rows: dict[str, list[dict[str, str]]] = {"fixture_shop": []}
        for line in self.lines.values():
            package = "fixture_till" if line.till else "fixture_shop"
            rows.setdefault(package, []).append(
                {
                    "order_line_id": line.id,
                    "order_date": line.day,
                    "customer_id": line.customer,
                    "customer_email": line.email,
                    "city": line.city,
                    "net_sales_eur": line.net_sales,
                    "cost_eur": line.cost,
                    "loaded_timestamp": line.loaded,
                }
            )
        for package, held in rows.items():
            (self.root / "pipelines" / package / "rows.json").write_text(
                json.dumps(held)
            )

    def loads_two_stores(self) -> None:
        """The shop's lines go to the raw lake, merged as a large table's are. A
        till's go to the build file, and the staging model reads both."""
        packages = self.root / "pipelines"
        shutil.copytree(packages / "fixture_shop", packages / "fixture_till")
        till = packages / "fixture_till/__init__.py"
        till.write_text(till.read_text().replace("fixture_shop", "fixture_till"))
        shop = packages / "fixture_shop/__init__.py"
        text = shop.read_text()
        replace_all = 'write_disposition="replace"'
        assert replace_all in text
        merge = 'write_disposition="merge", primary_key="order_line_id"'
        shop.write_text(text.replace(replace_all, merge))
        (packages / "fixture_shop/pipeline.yml").write_text("store: lake\n")

        models = self.root / "transform/models/staging"
        staging = yaml.safe_load((models / "staging.yml").read_text())
        (source,) = staging["sources"]
        staging["sources"] = [
            {**source, "database": "raw_lake"},
            {**source, "name": "fixture_till", "schema": "raw_fixture_till"},
        ]
        (models / "staging.yml").write_text(yaml.safe_dump(staging, sort_keys=False))
        sql = (models / "stg_order_lines.sql").read_text().rstrip()
        assert '"fixture_shop"' in sql
        (models / "stg_order_lines.sql").write_text(
            f"{sql}\nunion all\n{sql.replace('fixture_shop', 'fixture_till')}\n"
        )

    def corrected(self, id: str, loaded: str, **changes: Any) -> Line:
        return replace(self.lines[id], loaded=loaded, **changes)

    def edit(self, path: str, *changes: tuple[str, str]) -> None:
        """Change a file of the dbt project as a person would."""
        file = self.root / "transform/models" / path
        text = file.read_text()
        for old, new in changes:
            assert old in text, (path, old)
            text = text.replace(old, new)
        file.write_text(text)

    def name_returns(self, root: Path) -> None:
        """Add the dimension of the new column to the semantic layer in root."""
        file = root / "models" / f"{MART}.model.aml"
        text = file.read_text()
        file.write_text(text[: text.rindex("}")] + RETURNS + "}\n")

    def drops(self, id: str) -> None:
        """The source no longer holds a line."""
        del self.lines[id]
        self.holds()

    def commit(self) -> None:
        """What was edited ships as a commit of its own, as a deploy has it."""
        self.commits += 1
        os.environ["GIT_SHA"] = f"{self.commits:040x}"

    def project(self) -> Project:
        return load_project(self.root)

    def chain(self, **arguments: object) -> Outcome:
        return execute(self.project(), "chain", trigger="manual", arguments=arguments)

    def stored_lines(self) -> set[str]:
        """The order lines the intermediate model holds in the build file."""
        with duckdb.connect(str(self.build), read_only=True) as connection:
            rows = connection.execute(
                "select order_line_id from intermediate.int_order_lines"
            ).fetchall()
        return {str(id) for (id,) in rows}


def locked(connection: psycopg.Connection, run_id: str) -> dict[str, list[str]]:
    """Each column the run's lineage step locked, with the tags it lacks."""
    rows = connection.execute(
        "select node_id, tags from policy_tag_lineage_flag where run_id = %s",
        (run_id,),
    ).fetchall()
    return {str(id): list(tags) for id, tags in rows}


def selection(connection: psycopg.Connection, run_id: str) -> dict[str, Any]:
    """What the run's dbt build records of the models it was told to build."""
    row = connection.execute(
        "select detail->'selection' from run_step "
        "where run_id = %s and kind = 'dbt_build' and name = 'dbt build'",
        (run_id,),
    ).fetchone()
    assert row is not None
    return dict(row[0] or {})


def plain(field: str, value: Any) -> Any:
    """A cell of an answer as clean_build writes it: the api sends a date with a
    time and a decimal as text."""
    if value is None:
        return None
    if field == "order_date":
        return str(value)[:10]
    numeric = field.startswith("number_of_") or field.endswith("_eur")
    return Decimal(str(value)) if numeric else value


class Reader:
    """One person, asking the api for the mart."""

    def __init__(self, api: Api, email: str) -> None:
        self.client = api.client(email)

    def ask(self, *fields: str) -> httpx.Response:
        """Each request has a limit of its own: the api answers a repeated one
        from the answer it kept, which would hide rows served by a failed run."""
        named = ", ".join(f"{field}: {MART}.{field}" for field in fields)
        return self.client.post(
            "/api/v1/query",
            json={
                "dataset": "customer_days",
                "aql": f"explore {{ dimensions {{ {named} }} "
                "sorts { order_date asc, customer_id asc } }",
                "limit": next(LIMITS),
            },
        )

    def rows(self, *fields: str) -> list[Row]:
        answer = self.ask(*fields)
        assert answer.status_code == 200, answer.text
        return [
            tuple(map(plain, fields, row)) for row in answer.json()["result"]["records"]
        ]

    def refusal(self, *fields: str) -> str:
        answer = self.ask(*fields)
        assert answer.status_code == 403, answer.text
        return str(answer.json()["error"])


@pytest.fixture
def server(docker_engine: None) -> Iterator[Database]:
    """A server of the test's own: the people it signs in would stay in the
    worker's shared one."""
    database = start_database(name=container_name() + "_incremental")
    yield database
    docker("rm", "--force", "--volumes", database.container)


@pytest.fixture
def shop(database: Database, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Shop:
    for name in ("build", "marts", "anfra_config"):
        (tmp_path / name).mkdir()
    shop = Shop(tmp_path / "project", tmp_path / "build/build.duckdb")
    monkeypatch.setenv("MARTS_URI", (tmp_path / "marts").as_uri())
    monkeypatch.setenv("PROJECT_ROOT", str(shop.root))
    monkeypatch.setenv("GIT_SHA", GIT_SHA)
    monkeypatch.setenv("BUILD_DISK_FLOOR_BYTES", "0")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    return shop


@pytest.fixture
def api(
    shop: Shop, database: Database, testkit_cerbos: Cerbos, tmp_path: Path
) -> Iterator[Api]:
    """The api and anfra over the shop, as a deployment serves it: both outlive
    every chain, and see each one's marts when it publishes."""
    baked = testkit_api.bake(shop.root, tmp_path / "served_project")
    shop.name_returns(baked / "semantic")
    semantic = tmp_path / "anfra"
    for name in ("models", "datasets"):
        shutil.copytree(baked / "semantic" / name, semantic / name)
    (semantic / ".anfra").mkdir()
    prepare_serving_source(semantic)
    (semantic / ".anfra/config.yml").write_text("aql:\n  compiler:\n    version: v2\n")
    served = tmp_path / "anfra_config"
    (semantic / ".anfra/data_sources.yml").symlink_to(served / "data_sources.yml")
    compose = yaml.safe_load((CHECKOUT / "stack/compose.yml").read_text())
    with (
        anfra.server(
            compose["x-base-images"]["anfra"],
            semantic,
            (served, tmp_path / "marts"),
            container_name() + "_incremental_anfra",
        ) as anfra_url,
        testkit_api.server(
            baked,
            database,
            cerbos_url=testkit_cerbos.url,
            anfra_url=anfra_url,
            git_sha=GIT_SHA,
        ) as running,
    ):
        for email, roles in PEOPLE.items():
            running.add_person(email, roles)
        yield running


class Runs:
    """The shop's chains, and what both people read after each. The api starts
    once a first build is there for it to serve."""

    def __init__(self, shop: Shop, request: pytest.FixtureRequest) -> None:
        self.shop = shop
        self.request = request
        self.hidden = {"customer_email"}

    def chain(self, step: str, **arguments: object) -> dict[str, Any]:
        """A chain that passes and locks no column."""
        outcome = self.shop.chain(**arguments)
        assert outcome.status == "passed", (step, outcome.error)
        with psycopg.connect(os.environ["DATABASE_URL"]) as connection:
            assert locked(connection, outcome.run_id) == {}, step
            return selection(connection, outcome.run_id)

    def check(
        self, step: str, expected: list[Row], *, fields: tuple[str, ...] = FIELDS
    ) -> None:
        """What both people read now. The analyst holds the roles of both tags
        the mart carries; the viewer holds none."""
        api: Api = self.request.getfixturevalue("api")
        analyst, viewer = Reader(api, ANALYST), Reader(api, VIEWER)
        assert analyst.rows(*fields) == expected, step
        at = {name: position for position, name in enumerate(fields)}
        clear = [name for name in fields if name not in self.hidden | {"cost_eur"}]
        masked = viewer.rows(*clear, *sorted(self.hidden))
        assert [row[: len(clear)] for row in masked] == [
            tuple(row[at[name]] for name in clear) for row in expected
        ], step
        assert masked and all(
            HASH.fullmatch(value) for row in masked for value in row[len(clear) :]
        ), step
        assert viewer.refusal(*clear, "cost_eur") == "masked_field_denied", step


FIRST_LINES = (
    Line("a1", "2026-01-05", "ann", "10.00", "4.00", "2026-01-06 01:00:00"),
    Line("a2", "2026-01-05", "ann", "20.50", "9.00", "2026-01-06 01:00:00"),
    Line("b1", "2026-01-05", "bo", "-5.00", "-2.00", "2026-01-06 01:00:00"),
    Line("b2", "2026-01-06", "bo", "40.00", "15.00", "2026-01-07 01:00:00"),
    Line("b3", "2026-01-06", "bo", "-8.00", "-3.00", "2026-01-07 01:00:00"),
)
NEW_DAY = Line("c1", "2026-01-07", "cy", "70.00", "30.00", "2026-01-08 01:00:00")


def test_people_read_the_same_after_a_later_run(
    shop: Shop, request: pytest.FixtureRequest
) -> None:
    """The short part, which mb check runs for a change to a step of the chain."""
    runs = Runs(shop, request)
    step = "first build"
    shop.holds(*FIRST_LINES)
    runs.chain(step)
    runs.check(step, clean_build(shop.lines.values()))

    # 15 December 2026: this run locked the columns and left the rows right.
    step = "nothing new"
    runs.chain(step)
    runs.check(step, clean_build(shop.lines.values()))

    # A new day, a late line for an old one, and an old line whose amount and
    # customer changed, so a row of its day must go.
    step = "new, late and changed lines"
    shop.holds(
        NEW_DAY,
        Line("a3", "2026-01-05", "ann", "1.25", "0.50", "2026-01-08 01:00:00"),
        shop.corrected("b1", "2026-01-08 01:00:00", customer="di", net_sales="-6.00"),
    )
    runs.chain(step)
    runs.check(step, clean_build(shop.lines.values()))


def packages_loaded(warehouse: DuckdbWarehouse) -> tuple[list[str], list[str]]:
    """The packages' schemas in the raw lake, and those in the build file."""
    with duckdb.connect(str(warehouse.build_path), read_only=True) as connection:
        in_build = raw_lake.loaded_schemas(connection)
    return sorted(warehouse.raw_lake.loaded_schemas()), sorted(in_build)


def test_people_read_both_stores_after_a_load_into_a_lake_that_is_there(
    shop: Shop,
    request: pytest.FixtureRequest,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """A pipeline with `store: lake` beside one that loads into the build file.
    Each chain is the runner's own, so every child gets its real environment."""
    runs = Runs(shop, request)
    shop.loads_two_stores()
    till = Line("t1", "2026-01-05", "ann", "3.00", "1.00", "2026-01-06 01:00:00")
    step = "the load that makes the lake"
    shop.holds(*FIRST_LINES, replace(till, till=True))
    runs.chain(step)
    runs.check(step, clean_build(shop.lines.values()))

    warehouse = load_warehouse(shop.project().stack.warehouse)
    assert isinstance(warehouse, DuckdbWarehouse)
    stores = (["raw_fixture_shop"], ["raw_fixture_till"])
    assert packages_loaded(warehouse) == stores

    # Both sources have a new line, and one line in each store changed.
    step = "a load into the lake that is there"
    shop.holds(
        NEW_DAY,
        shop.corrected("b1", "2026-01-08 01:00:00", net_sales="-6.00"),
        shop.corrected("t1", "2026-01-08 01:00:00", net_sales="4.50"),
        replace(NEW_DAY, id="t2", customer="bo", till=True),
    )
    runs.chain(step)
    runs.check(step, clean_build(shop.lines.values()))
    assert packages_loaded(warehouse) == stores
    with psycopg.connect(os.environ["DATABASE_URL"]) as connection:
        copies = connection.execute(
            "select status from run_step where name = %s", (raw_lake.STEP,)
        ).fetchall()
    # The first build copies a lake that was never copied. The next is a week on.
    assert copies == [("passed",)]

    # The mart alone: what it reads is loaded and not built, so it stays.
    step = "the mart alone"
    before = clean_build(shop.lines.values())
    shop.holds(Line("c2", "2026-01-08", "cy", "5.00", "2.00", "2026-01-09 01:00:00"))
    runs.chain(step, select="fct_customer_days")
    runs.check(step, before)

    step = "no load"
    loaded = clean_build(shop.lines.values())
    shop.holds(Line("c3", "2026-01-06", "cy", "6.00", "2.00", "2026-01-09 02:00:00"))
    runs.chain(step, skip_load=True)
    runs.check(step, loaded)

    # A week on the disk is full: the copy is stopped once it has written, and every
    # step after it, and the next chain's load, must find the room it had taken.
    with psycopg.connect(os.environ["DATABASE_URL"]) as connection:
        connection.execute(
            "update run_step set started_at = started_at - interval '8 days' "
            "where name = %s",
            (raw_lake.STEP,),
        )
    fill_the_disk_with_a_copy(warehouse, monkeypatch, tmp_path)
    for step in ("a copy the floor stops", "the chain after it"):
        runs.chain(step)
        runs.check(step, clean_build(shop.lines.values()))
        with psycopg.connect(os.environ["DATABASE_URL"]) as connection:
            # Stopped by the floor, not failed for some other reason.
            assert connection.execute(
                "select status, detail->>'error' from run_step where name = %s "
                "order by started_at",
                (raw_lake.STEP,),
            ).fetchall() == [("passed", None), ("failed", codes.BUILD_DISK_FLOOR)], step
        assert len(list(warehouse.raw_lake.folder.glob("data-*"))) == 1, step
        assert not (warehouse.raw_lake.folder / raw_lake_step.NEW_CATALOG).exists()


def fill_the_disk_with_a_copy(
    warehouse: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A disk with room for one raw lake, and a copy that takes its time once it has
    written its own. The copy says when it has written: DuckLake keeps a table's few
    rows in the catalog, so the fixture's lakes hold no data file to count."""
    script = tmp_path / "slow_copy.py"
    written = tmp_path / "copy_written"
    script.write_text(
        "import importlib.util as loader, pathlib, sys, time\n"
        f"spec = loader.spec_from_file_location('step', {raw_lake_step.__file__!r})\n"
        "step = loader.module_from_spec(spec)\n"
        "spec.loader.exec_module(step)\n"
        "fill = step.fill\n"
        "def slow(*given):\n"
        "    fill(*given)\n"
        f"    pathlib.Path({str(written)!r}).touch()\n"
        "    time.sleep(120)\n"
        "step.fill = slow\n"
        "step.main(sys.argv[1:])\n"
    )

    def free(_: object) -> int:
        """Full while the copy's data folder stands beside the lake's, once it has
        written; free again only when what the copy took is cleared."""
        lakes = [p for p in warehouse.raw_lake.folder.glob("data-*") if p.is_dir()]
        return 0 if written.exists() and len(lakes) > 1 else 2**40

    monkeypatch.setattr(raw_lake_step, "__file__", str(script))
    monkeypatch.setattr(disk_floor, "free_bytes", free)
    monkeypatch.setenv(disk_floor.BUILD_DISK_FLOOR, "1")


def test_people_read_what_a_clean_build_gives_after_every_other_kind_of_run(
    shop: Shop, request: pytest.FixtureRequest
) -> None:
    runs = Runs(shop, request)
    chain, check = runs.chain, runs.check
    shop.holds(*FIRST_LINES, NEW_DAY)
    step = "first build"
    chain(step)
    check(step, clean_build(shop.lines.values()))

    # The mart alone: its input is not built, so it stays as it was.
    step = "the mart alone"
    before = clean_build(shop.lines.values())
    shop.holds(Line("c2", "2026-01-08", "cy", "5.00", "2.00", "2026-01-09 01:00:00"))
    chain(step, select="fct_customer_days")
    check(step, before)

    # The line that run loaded and left unbuilt reaches the mart now. One the
    # source has had since does not.
    step = "no load"
    loaded = clean_build(shop.lines.values())
    shop.holds(Line("c3", "2026-01-06", "cy", "6.00", "2.00", "2026-01-09 02:00:00"))
    chain(step, skip_load=True)
    check(step, loaded)

    # A commit changes the SQL and adds a column, and a wrong amount arrives with
    # its first run. The intermediate model has stored the new lines by the time
    # the dbt test fails. Nothing of the run is served.
    step = "a failed run"
    shop.edit(
        "marts/fct_customer_days.sql",
        ("sum(net_sales_eur)", "sum(greatest(net_sales_eur, 0))"),
        (
            "    max(loaded_timestamp) as",
            "    cast(count(*) filter (where net_sales_eur < 0) as bigint)"
            " as number_of_returns,\n    max(loaded_timestamp) as",
        ),
    )
    shop.edit(
        "marts/marts.yml",
        (
            "      - { name: last_loaded",
            "      - { name: number_of_returns, data_type: bigint, meta: *clear }\n"
            "      - { name: last_loaded",
        ),
    )
    shop.name_returns(shop.root / "semantic")
    shop.commit()
    shop.holds(
        Line("d1", "2026-01-06", "di", "12.00", "6.00", "2026-01-10 01:00:00"),
        Line("d2", "2026-01-09", "di", "99999.00", "40.00", "2026-01-10 01:00:00"),
    )
    failed = shop.chain()
    assert failed.status == "failed"
    assert "dbt build exited" in str(failed.error), failed.error
    assert "d1" in shop.stored_lines(), step
    check(step, loaded)

    # The fix is a commit of its own. Its run must still see those lines as new to
    # the mart, and the changed SQL reaches only their days: the others keep the
    # old rule, and no number in the new column. It must also know what the failed
    # run left in the intermediate model, or every column locks.
    step = "the run after a failed one"
    shop.commit()
    shop.holds(shop.corrected("d2", "2026-01-11 01:00:00", net_sales="99.00"))
    chain(step)
    built = {"2026-01-06", "2026-01-09"}
    old = clean_build(shop.lines.values())
    new = clean_build(shop.lines.values(), returns=True)
    mixed = sorted(
        [(*row, None) for row in old if row[0] not in built]
        + [row for row in new if row[0] in built],
        key=lambda row: row[:2],
    )
    fields = (*FIELDS, "number_of_returns")
    check(step, mixed, fields=fields)

    # The city turns out to name a person. dbt's state comparison leaves out a
    # column's meta, and the mask must cover rows that several runs built.
    step = "a tag added to the source"
    tagged = (
        "{ name: city, meta: {} }",
        "{ name: city, meta: { policy_tags: [pii] } }",
    )
    shop.edit("staging/staging.yml", tagged)
    for path in ("intermediate/intermediate.yml", "marts/marts.yml"):
        shop.edit(
            path,
            (
                "{ name: city, data_type: varchar, meta: *clear }",
                "{ name: city, data_type: varchar,"
                " meta: { policy_tags: [pii], declassify: { cost: No price } } }",
            ),
        )
    shop.commit()
    runs.hidden.add("city")
    selected = chain(step, select="state:modified+")
    assert "state_run_id" in selected, (step, selected)
    check(step, mixed, fields=fields)

    step = "a rebuild of the mart and its inputs"
    chain(step, select="+fct_customer_days", full_refresh=True)
    check(step, new, fields=fields)

    # Only a rebuild of the intermediate model forgets a line the source dropped.
    step = "a rebuild of everything, the mart now a table"
    shop.edit(
        "marts/fct_customer_days.sql",
        ('materialized="incremental"', 'materialized="table"'),
    )
    shop.commit()
    shop.drops("c1")
    chain(step, full_refresh=True)
    check(step, clean_build(shop.lines.values(), returns=True), fields=fields)

    step = "table to incremental"
    shop.edit(
        "marts/fct_customer_days.sql",
        ('materialized="table"', 'materialized="incremental"'),
    )
    shop.commit()
    shop.holds(
        Line("a4", "2026-01-05", "ann", "-2.00", "-1.00", "2026-01-13 01:00:00"),
        Line("e1", "2026-01-10", "eve", "8.00", "3.00", "2026-01-13 01:00:00"),
    )
    chain(step)
    check(step, clean_build(shop.lines.values(), returns=True), fields=fields)


def test_a_mart_that_was_not_rebuilt_keeps_its_earlier_tags(
    shop: Shop, request: pytest.FixtureRequest
) -> None:
    """Whatever the project's files say by then, until a run builds it."""
    runs = Runs(shop, request)
    shop.holds(*FIRST_LINES)
    shop.edit(
        "marts/fct_customer_days.sql",
        ('materialized="incremental"', 'materialized="table"'),
    )
    step = "a table"
    runs.chain(step)
    runs.check(step, clean_build(shop.lines.values()))

    shop.edit(
        "marts/fct_customer_days.sql",
        ("max(customer_email) as", "sha256(max(customer_email)) as"),
    )
    shop.edit(
        "marts/marts.yml",
        (
            "          policy_tags: [pii]\n          declassify: { cost: No price }",
            "          declassify: { pii: Hashed, cost: No price }",
        ),
    )
    shop.commit()
    fields = ("order_date", "customer_id", "customer_email")
    viewer = Reader(request.getfixturevalue("api"), VIEWER)
    for arguments in ({"exclude": MART}, {"select": "int_order_lines"}):
        held = shop.chain(**arguments)
        emails = [email for *_, email in viewer.rows(*fields)]
        assert emails and all(map(HASH.fullmatch, emails)), (arguments, emails)
        # Publishing would lock the column, so the served run stays.
        assert held.status == "failed", arguments
        for part in ("new_locks_held", "customer_email in an earlier run", f"{MART}+"):
            assert part in str(held.error), held.error

    runs.chain("a run that builds it", select=MART)
    emails = [email for *_, email in viewer.rows(*fields)]
    assert emails
    assert all(re.fullmatch(r"[0-9a-f]{64}", email) for email in emails)
