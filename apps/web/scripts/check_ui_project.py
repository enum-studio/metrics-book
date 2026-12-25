"""The example project check:ui starts the api on, and the catalog it seeds.

stage <dir>: copies examples/ecommerce to <dir> and adds the brand/ and
catalog/*.json that mb build bakes into the api image, made by the CLI's own code.

runs: a week of hourly runs for Data sources, called by check:ui alone.
inbox <person>: fills the signed-in screenshot reader's inbox with numeric,
withheld and read notifications after the reader's first sign-in.

seed <dir> <cache> <client>: clears the auth rate limits, so runs close together
are not refused their sign-in, deletes the OAuth client named <client> that the
last run registered for /consent, empties the catalog and the runs, then fills
them from <cache>/<key>/, or, when that is missing, runs the real catalog job
on <dir> over the template's sample build, as test_template_lineage.py does,
and saves what it wrote there. The key hashes every input of that job, so a
second run reuses the seed and a changed input makes a new one. Reads
DATABASE_URL (jobs_rw, the job's own role), MIGRATOR_DATABASE_URL (the tables'
owner, which empties and fills them) and GIT_SHA.
"""

import json
import os
import shutil
import sys
import tempfile
from datetime import UTC, datetime, timedelta
from ipaddress import ip_address
from pathlib import Path
from uuid import uuid4

import duckdb
import psycopg
from psycopg import sql
from psycopg.types.json import Jsonb

from metrics_book.brand import edit
from metrics_book.brand.reset import reset
from metrics_book.dataset_catalog import catalog_json
from metrics_book.dev.brand_image import stage_brand
from metrics_book.image_dbt import compile_inputs, compiled_models
from metrics_book.model_domains_catalog import (
    COMPILED_FILE,
    MANIFEST,
    compiled_manifest,
    model_domains_catalog,
)
from metrics_book.model_domains_catalog import FILE as MODEL_DOMAINS_FILE
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import load_project
from metrics_book.report_catalog import report_catalog_json
from metrics_book.secret_catalog import secret_catalog_json
from metrics_book_runner import records
from metrics_book_runner.catalog.embed import KEY_NAMES
from metrics_book_runner.context import JobContext, secret_values
from metrics_book_runner.jobs import catalog
from metrics_book_runner.lock import take_build_lock
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

CHECKOUT = Path(__file__).resolve().parents[3]
TESTKIT = CHECKOUT / "stack/testkit/src"
EXAMPLE = Path("examples/ecommerce")
SEED_INPUTS = (
    EXAMPLE,
    Path("templates/ecommerce"),
    Path("stack/testkit/fixtures/reports"),
    Path("stack/runner/src"),
    Path("apps/api/drizzle"),
    Path("apps/cli/src/metrics_book"),
    Path("uv.lock"),
    Path("stack/compose.yml"),
    Path("apps/web/scripts/check_ui_project.py"),
)
# What one catalog run writes, parents first so each copy finds the rows it
# references. Emptied with cascade, which also clears what other runs hung on run.
SEEDED = ("run", "run_step", "catalog_sync", "catalog_node", "catalog_edge")


def testkit_on_path() -> None:
    """API fixtures and check-ui run this script without pytest's pythonpath;
    testkit is test code in this checkout, not an installed package."""
    if str(TESTKIT) not in sys.path:
        sys.path.insert(0, str(TESTKIT))


def stage(target: Path) -> None:
    testkit_on_path()
    import testkit

    if target.exists():
        shutil.rmtree(target)
    testkit.example(target)
    from testkit.reports import install_reports

    install_reports(target)
    (target / "access/assignments.yml").unlink(missing_ok=True)
    (target / "records").mkdir(exist_ok=True)
    (target / "records/annotation.yml").write_text(
        "attach: {metrics: [total_net_sales_excl_vat], date: range, narrow_by: []}\n"
        "fields: [{name: text, type: text, max: 280}]\n"
        "edit: role\n"
        "roles: [admin]\n"
    )
    # The screens are checked in the core's own look, not the sample shop's.
    if refusals := edit.run(target, "reset", [reset(None)], dry_run=False).refusals:
        raise RuntimeError(f"the default look was refused: {refusals}")
    shutil.rmtree(target / "brand", ignore_errors=True)
    shutil.copytree(stage_brand(target), target / "brand")
    (target / "catalog").mkdir()
    (target / "catalog/datasets.json").write_text(catalog_json(target))
    (target / "catalog/pages.json").write_text(page_catalog_json(target))
    (target / "catalog/reports.json").write_text(report_catalog_json(target))
    (target / "catalog/secrets.json").write_text(
        secret_catalog_json(load_project(target))
    )
    # The map of restricted domains the api refuses to start without, made as
    # the api build makes it, from a dbt manifest that the staged tree does not keep.
    from testkit.dbt import run_dbt

    run_dbt(
        "deps",
        "--project-dir",
        str(target / "transform"),
        cwd=CHECKOUT,
        capture_output=False,
        timeout=600,
    )
    # With a restricted domain the build decides on the models it compiled, without
    # one on the parse's manifest.
    record = compiled_models(target, compile_inputs(target))
    manifest = target / MANIFEST
    manifest.parent.mkdir(parents=True, exist_ok=True)
    compiled = manifest.parent / COMPILED_FILE
    if record is None:
        manifest.write_text(json.dumps(compiled_manifest(target)))
    else:
        compiled.write_text(json.dumps(record))
    try:
        document = model_domains_catalog(target, compiled=compiled)
    finally:
        manifest.unlink(missing_ok=True)
        compiled.unlink(missing_ok=True)
    (target / "catalog" / MODEL_DOMAINS_FILE).write_text(
        json.dumps(document, separators=(",", ":"))
    )


def seed_records(
    owner: psycopg.Connection[tuple[object, ...]],
    project_root: Path,
    entity_key: str | None = None,
) -> None:
    declared = json.loads((project_root / "catalog/pages.json").read_text())
    annotation = next(
        item for item in declared["record_types"] if item["name"] == "annotation"
    )
    owner.execute(
        "insert into record_type(name,attach,fields,edit,roles,deployed_at) "
        "values (%s,%s,%s,%s,%s,now()) on conflict (name) do nothing",
        (
            "annotation",
            Jsonb(annotation["attach"]),
            Jsonb(annotation["fields"]),
            annotation["edit"],
            annotation["roles"],
        ),
    )
    record_id = "1381857b-1d1b-4c24-8314-c717653b5076"
    owner.execute(
        "insert into record(id,type,attach_metric,attach_from,attach_to,"
        "created_by,created_by_kind) "
        "values (%s,'annotation',%s,'2026-09-07','2026-09-07','check:ui','person') "
        "on conflict (id) do nothing",
        (record_id, "total_net_sales_excl_vat"),
    )
    owner.execute(
        "insert into record_version(record_id,version,fields,author) "
        "values (%s,1,%s,'check:ui') on conflict (record_id,version) do nothing",
        (record_id, Jsonb({"text": "Autumn campaign began."})),
    )

    for record_type in declared["record_types"]:
        if record_type["name"] not in ("order_note", "order_follow_up"):
            continue
        owner.execute(
            "insert into record_type(name,entity,key,fields,edit,deployed_at) "
            "values (%s,%s,%s,%s,%s,now()) on conflict (name) do nothing",
            (
                record_type["name"],
                record_type["entity"],
                record_type["key"],
                Jsonb(record_type["fields"]),
                record_type["edit"],
            ),
        )
    if entity_key is None:
        return
    note_id = "3c915fc3-c5f6-4df0-9d40-027f6eab71cb"
    owner.execute(
        "insert into record(id,type,entity_key,created_by,created_by_kind) "
        "values (%s,'order_note',%s,'check:ui','person') on conflict (id) do nothing",
        (note_id, entity_key),
    )
    for version, text in enumerate(("Delivery requested.", "Delivery confirmed."), 1):
        owner.execute(
            "insert into record_version(record_id,version,fields,author,at) "
            "values (%s,%s,%s,'check:ui',%s) "
            "on conflict (record_id,version) do nothing",
            (note_id, version, Jsonb({"note": text}), f"2026-09-0{version}T12:00:00Z"),
        )
    follow_up_id = "8a4f2f0e-6d0b-4c53-9b8e-5f1d2c7a9e10"
    owner.execute(
        "insert into record(id,type,entity_key,created_by,created_by_kind) "
        "values (%s,'order_follow_up',%s,'check:ui','person') "
        "on conflict (id) do nothing",
        (follow_up_id, entity_key),
    )
    owner.execute(
        "insert into record_version(record_id,version,fields,author,at) "
        "values (%s,1,%s,'check:ui','2026-09-03T12:00:00Z') "
        "on conflict (record_id,version) do nothing",
        (
            follow_up_id,
            Jsonb({"status": "solved", "note": "The carrier found the parcel."}),
        ),
    )


# Channel, net sales, change, hours since it fired, and whether it was read.
CHANNELS_DOWN = (
    ("web", "64210.50", "-0.184", 1, False),
    ("app", "21877.25", "-0.227", 1, False),
    ("store", "18344.00", "-0.151", 25, True),
)


def seed_inbox(owner: psycopg.Connection[tuple[object, ...]], person: str) -> None:
    now = datetime.now(UTC)
    owner.execute(
        "insert into notification(id,recipient_user_id,rule,severity,"
        'metric,period,"group",'
        "value,change,withheld,link,created_at,read_at) values "
        "('d3a75321-6483-42cf-8eb1-41dc930d6c01',%s,'net_sales_down','warning',"
        "'ecommerce_sales.total_net_sales_excl_vat','2026-11-16','{}',123456.78,-0.125,false,"
        "'/catalog/metrics/ecommerce_sales/total_net_sales_excl_vat',%s,null),"
        "('d3a75321-6483-42cf-8eb1-41dc930d6c02',%s,'costs_up','critical',"
        "'ecommerce_profit.total_cost_of_goods_sold_excl_vat','2026-11-16','{}',null,null,true,"
        "'/catalog/metrics/ecommerce_profit/total_cost_of_goods_sold_excl_vat',%s,null),"
        "('d3a75321-6483-42cf-8eb1-41dc930d6c03',%s,'net_sales_down','warning',"
        "'ecommerce_sales.total_net_sales_excl_vat','2026-11-09','{}',145678.90,-0.05,false,"
        "'/catalog/metrics/ecommerce_sales/total_net_sales_excl_vat',%s,%s) "
        "on conflict(id) do update set recipient_user_id=excluded.recipient_user_id,"
        "created_at=excluded.created_at,read_at=excluded.read_at",
        (person, now, person, now, person, now - timedelta(days=1), now),
    )
    # One alert watched by sales channel: its values are one entry of the inbox.
    for number, (channel, value, change, hours, read_at) in enumerate(CHANNELS_DOWN):
        owner.execute(
            "insert into notification(id,recipient_user_id,rule,severity,"
            'metric,period,"group",value,change,withheld,link,created_at,read_at) '
            "values (%s,%s,'channel_sales_down','warning',"
            "'ecommerce_sales.total_net_sales_excl_vat','2026-11-16',%s,%s,%s,false,"
            "'/catalog/metrics/ecommerce_sales/total_net_sales_excl_vat',%s,%s) "
            "on conflict(id) do update set "
            "recipient_user_id=excluded.recipient_user_id,"
            "created_at=excluded.created_at,read_at=excluded.read_at",
            (
                f"d3a75321-6483-42cf-8eb1-41dc930d6c1{number}",
                person,
                Jsonb({"fct_orders_base__orders.sales_channel": channel}),
                value,
                change,
                now - timedelta(hours=hours),
                now if read_at else None,
            ),
        )
    stamp_current_catalog(owner, person)


def stamp_current_catalog(
    owner: psycopg.Connection[tuple[object, ...]], person: str
) -> None:
    """Ties the reader's numeric notifications to the catalog the api serves.

    The api shows a notification's value and label only while the row names
    the current passed catalog sync and its metric's semantic source digest, as
    an alert check writes them. Without both, every row reads as withheld.
    """
    owner.execute(
        "update notification n set catalog_sync_id=c.id,"
        "semantic_source_digest=s.attrs->>'semantic_source_digest' "
        "from (select id from catalog_sync where status='passed' "
        "order by started_at desc,id desc limit 1) c, catalog_node m "
        "join catalog_node s on s.id='dataset:'||m.dataset and s.kind='dataset' "
        "where n.recipient_user_id=%s and not n.withheld "
        "and m.id='metric:'||n.metric and m.kind='metric' "
        "and s.attrs ? 'semantic_source_digest'",
        (person,),
    )


TEAM_ALERT_PEOPLE = (
    ("team-alert-ana", "Ana Berg", "ana.berg@metrics-book.test", "finance"),
    ("team-alert-jonas", "Jonas Berg", "jonas.berg@metrics-book.test", "finance"),
    ("team-alert-peter", "Peter Lund", "peter.lund@metrics-book.test", "marketing"),
    ("team-alert-maja", "Maja Holm", "maja.holm@metrics-book.test", "marketing"),
)
# Finance's editors are the dev person, Ana and Jonas; marketing's is Peter
# alone, so the dev person sees View only there.
TEAM_ALERT_EDITORS = (
    ("finance", ("team-alert-ana", "team-alert-jonas")),
    ("marketing", ("team-alert-peter",)),
)
TEAM_ALERT_DROP = "d3a75321-6483-42cf-8eb1-41dc930d7a01"
TEAM_ALERT_COSTS = "d3a75321-6483-42cf-8eb1-41dc930d7a02"
TEAM_ALERT_REACH = "d3a75321-6483-42cf-8eb1-41dc930d7a03"
TEAM_ALERT_NOTIFICATION = "d3a75321-6483-42cf-8eb1-41dc930d7b01"


def seed_team_alerts(
    owner: psycopg.Connection[tuple[object, ...]],
    api: psycopg.Connection[tuple[object, ...]],
    person: str,
) -> None:
    """Two teams, their editors, three alerts with history, one notification.

    Who is on a team and who edits its alerts change only through the guarded
    functions People and `mb access` call, made as the signed-in dev admin on
    the api's own role. Alert rows, history and the notification are fixtures
    the owner writes, as the api security tests do. The rule trigger queues one
    alert_check per rule; they are deleted in the same transaction, so the
    stack's alert worker never sees one and never asks anfra.
    """
    now = datetime.now(UTC)
    for user_id, name, email, _team in TEAM_ALERT_PEOPLE:
        owner.execute(
            'insert into "user"(id,name,email,provider,email_verified_at_sign_in) '
            "values(%s,%s,%s,'dev',true) on conflict(id) do update set "
            "name=excluded.name,email=excluded.email",
            (user_id, name, email),
        )
    # The guarded functions run on another connection and must see the people.
    owner.commit()
    found = owner.execute(
        "select id from session where user_id=%s and expires_at>now() "
        "and impersonated_by is null order by expires_at desc limit 1",
        (person,),
    ).fetchone()
    if found is None:
        raise SystemExit("check:ui: the dev admin has no live session to seed teams")
    session = str(found[0])

    def apply(function: str, change: dict[str, object]) -> None:
        api.execute(
            sql.SQL("select {}(%s,%s,'web',null,%s,%s)").format(
                sql.Identifier(function)
            ),
            (person, session, uuid4(), Jsonb(change)),
        )

    def roles(user_id: str) -> set[str]:
        row = owner.execute(
            "select coalesce(access_person(%s)->'roles','[]'::jsonb)", (user_id,)
        ).fetchone()
        held = row[0] if row else []
        assert isinstance(held, list)
        return {str(role) for role in held}

    for user_id, _name, email, team in TEAM_ALERT_PEOPLE:
        if team not in roles(user_id):
            apply(
                "access_apply",
                {"kind": "create", "email": email, "provider": "dev",
                 "roles": [team], "attributes": {}},
            )  # fmt: skip
    # The dev admin joins both teams on the assignment that made them admin.
    if not {"finance", "marketing"} <= roles(person):
        assignment = owner.execute(
            "select id,revision,roles,attributes from access_assignment "
            "where accepted_user_id=%s and state='active' and claim_kind='ordinary' "
            "order by accepted_at limit 1",
            (person,),
        ).fetchone()
        if assignment is None:
            raise SystemExit("check:ui: the dev admin has no active assignment")
        assignment_id, revision, current, attributes = assignment
        assert isinstance(current, list)
        apply(
            "access_apply",
            {"kind": "update", "id": str(assignment_id), "revision": str(revision),
             "roles": sorted({*current, "finance", "marketing"}),
             "attributes": attributes or {}},
        )  # fmt: skip
    for team, people in TEAM_ALERT_EDITORS:
        wanted = sorted({*people, *((person,) if team == "finance" else ())})
        current_set = owner.execute(
            "select s.revision,coalesce(array_agg(e.user_id order by e.user_id) "
            "filter (where e.user_id is not null),'{}') from team_alert_editor_set s "
            "left join team_alert_editor e on e.role=s.role where s.role=%s "
            "group by s.revision",
            (team,),
        ).fetchone()
        revision, editors = current_set if current_set else (0, [])
        if editors != wanted:
            apply(
                "alert_editors_apply",
                {"role": team, "revision": str(revision), "people": wanted},
            )
    rules = (
        (TEAM_ALERT_DROP, "finance", "team-alert-ana", "Net sales fall",
         "ecommerce_sales.total_net_sales_excl_vat",
         {"change": "-5%", "against": "prior_period"}, "week", "warning"),
        (TEAM_ALERT_COSTS, "finance", "team-alert-jonas", "Cost of goods sold rises",
         "ecommerce_profit.total_cost_of_goods_sold_excl_vat",
         {"above": 250000}, "month", "critical"),
        (TEAM_ALERT_REACH, "marketing", "team-alert-peter", "Net sales below plan",
         "ecommerce_sales.total_net_sales_excl_vat",
         {"below": 90000}, "week", "info"),
    )  # fmt: skip
    for rule_id, team, creator, label, metric, condition, grain, severity in rules:
        owner.execute(
            "insert into team_alert_rule(id,role,created_by,updated_by,label,metric,"
            "condition,grain,severity) values(%s,%s,%s,%s,%s,%s,%s,%s,%s) "
            "on conflict(id) do update set label=excluded.label,metric=excluded.metric,"
            "condition=excluded.condition,grain=excluded.grain,"
            "severity=excluded.severity,enabled=true",
            (rule_id, team, creator, creator, label, metric, Jsonb(condition),
             grain, severity),
        )  # fmt: skip
    ids = [rule[0] for rule in rules]
    owner.execute("delete from alert_check where team_rule_id=any(%s::uuid[])", (ids,))
    owner.execute("delete from team_alert_change where rule_id=any(%s::uuid[])", (ids,))

    def snapshot(rule: tuple[object, ...], condition: object) -> Jsonb:
        return Jsonb(
            {"label": rule[3], "metric": rule[4], "condition": condition,
             "grain": rule[6], "severity": rule[7], "enabled": True}
        )  # fmt: skip

    drop, costs, reach = rules
    earlier = {"change": "-8%", "against": "prior_period"}
    history = (
        (drop, "team-alert-ana", "create", None, snapshot(drop, earlier), 9),
        (drop, "team-alert-jonas", "update", snapshot(drop, earlier),
         snapshot(drop, drop[5]), 2),
        (costs, "team-alert-jonas", "create", None, snapshot(costs, costs[5]), 5),
        (reach, "team-alert-peter", "create", None, snapshot(reach, reach[5]), 3),
    )  # fmt: skip
    for rule, actor, action, before, after, days in history:
        owner.execute(
            "insert into team_alert_change(rule_id,role,actor,action,"
            '"before","after","at") '
            "values(%s,%s,%s,%s,%s,%s,%s)",
            (
                rule[0],
                rule[1],
                actor,
                action,
                before,
                after,
                now - timedelta(days=days),
            ),
        )
    owner.execute(
        "insert into team_alert_mute(rule_id,user_id) values(%s,%s) "
        "on conflict do nothing",
        (TEAM_ALERT_COSTS, person),
    )
    owner.execute(
        "insert into notification(id,recipient_user_id,rule,severity,metric,period,"
        '"group",value,change,withheld,link,created_at,read_at,team_rule_id,'
        "team_alert_label,team_alert_revision,team_role) "
        "select %s,%s,'team_'||replace(r.id::text,'-',''),r.severity,r.metric,"
        "'2026-11-16','{}',123456.78,-0.125,false,"
        "'/catalog/metrics/ecommerce_sales/total_net_sales_excl_vat',%s,null,"
        "r.id,r.label,r.revision,r.role from team_alert_rule r where r.id=%s "
        "on conflict(id) do update set recipient_user_id=excluded.recipient_user_id,"
        "created_at=excluded.created_at,read_at=excluded.read_at,"
        "team_alert_revision=excluded.team_alert_revision",
        (TEAM_ALERT_NOTIFICATION, person, now, TEAM_ALERT_DROP),
    )
    stamp_current_catalog(owner, person)


def seed_runs(owner: psycopg.Connection[tuple[object, ...]]) -> None:
    """A week of hourly runs, so Data sources is shot with something on it:
    one failed and was run again by hand, and two planned loads did not run.
    No run has a publish step: the newest one names the served build, which
    the catalog job set."""
    sources = owner.execute(
        "select s.name, array_agg(r.name order by r.name) from catalog_node s "
        "join catalog_edge e on e.parent_id=s.id and e.edge_type='contains' "
        "join catalog_node r on r.id=e.child_id and r.kind='resource' "
        "where s.kind='source' and s.id not like 'template:%' group by s.name "
        "order by s.name"
    ).fetchall()
    now = datetime.now(UTC)
    hour = now.replace(minute=0, second=0, microsecond=0)
    starts = [(hour - timedelta(hours=back), back) for back in range(7 * 24, -1, -1)]
    runs = [(at, "schedule", back) for at, back in starts if back not in (7, 8)]
    runs.append((hour - timedelta(hours=4, minutes=-25), "manual", -1))
    for at, trigger, back in sorted(runs):
        begun = at + timedelta(seconds=9)
        ended = begun + timedelta(minutes=4, seconds=(back * 37) % 90)
        if ended > now:
            continue
        failed = back == 4
        row = owner.execute(
            "insert into run(job,trigger,git_sha,status,started_at,finished_at) "
            "values('chain',%s,%s,%s,%s,%s) returning id",
            (
                trigger,
                os.environ["GIT_SHA"],
                "failed" if failed else "passed",
                begun,
                ended,
            ),
        ).fetchone()
        assert row is not None
        steps: list[tuple[str, str, datetime, int, str, int | None]] = []
        for index, (name, resources) in enumerate(sources):
            broke = failed and index == len(sources) - 1
            loaded = begun + timedelta(seconds=20 * index)
            assert isinstance(resources, list)
            for place, resource in enumerate(resources):
                state = "failed" if broke and place == 0 else "passed"
                rows = None if state == "failed" else 40 + (back * 13 + place * 7) % 60
                steps.append(
                    ("dlt_resource", f"{name}.{resource}", loaded, 900, state, rows)
                )
            steps.append(
                (
                    "dlt_pipeline",
                    str(name),
                    loaded,
                    18_000,
                    "failed" if broke else "passed",
                    None,
                )
            )
        if not failed:
            steps.append(
                (
                    "dbt_build",
                    "dbt build",
                    begun + timedelta(seconds=60),
                    170_000,
                    "passed",
                    None,
                )
            )
        for step in steps:
            owner.execute(
                "insert into run_step(run_id,kind,name,started_at,wall_ms,status,rows) "
                "values(%s,%s,%s,%s,%s,%s,%s)",
                (row[0], *step),
            )


def seed_sample_read(owner: psycopg.Connection[tuple[object, ...]]) -> None:
    """The chain that read and published what the stack serves, on the morning
    after the sample's last day (sample-day.ts). The api takes the last complete
    day from it, so a guide and the book end where the sample does, whatever day
    the shots are taken."""
    run = owner.execute(
        "insert into run(job,trigger,git_sha,status,started_at,finished_at) "
        "values('chain','schedule',%s,'passed',%s,%s) returning id",
        (os.environ["GIT_SHA"], "2026-10-25T02:00:00Z", "2026-10-25T02:05:00Z"),
    ).fetchone()
    assert run is not None
    for kind, name, at in (
        ("dbt_build", "dbt build", "2026-10-25T02:01:00Z"),
        ("publish", "publish", "2026-10-25T02:04:00Z"),
    ):
        owner.execute(
            "insert into run_step(run_id,kind,name,started_at,wall_ms,status) "
            "values(%s,%s,%s,%s,30000,'passed')",
            (run[0], kind, name, at),
        )


def seed_key(inputs: tuple[Path, ...] = SEED_INPUTS) -> str:
    testkit_on_path()
    from testkit.semantic import visible_key

    return visible_key(inputs, CHECKOUT)


def prepare_api_semantic() -> Path:
    testkit_on_path()
    import testkit

    return testkit.semantic()


def run_catalog_job(project_root: Path) -> None:
    # Words only: a seed for screenshots must not spend money on embeddings.
    for name in KEY_NAMES.values():
        os.environ.pop(name, None)
    # stage() installed the project's dbt packages.
    project = load_project(project_root)
    git_sha = os.environ["GIT_SHA"]
    build = prepare_api_semantic() / "build"
    # dbt opens the warehouse read-write, so the job gets a private copy of the
    # build, as the runner's lineage test does, and the shared one stays as
    # every other reader expects it.
    with tempfile.TemporaryDirectory(prefix="mb_seed_catalog_") as directory:
        private = Path(directory) / "build"
        shutil.copytree(build, private)
        # A lake's catalog names its data folder by absolute path, so the copy
        # is pointed at its own.
        with duckdb.connect(str(private / "lake" / "lake.ducklake")) as catalog_file:
            catalog_file.execute(
                "update ducklake_metadata set value = ? where key = 'data_path'",
                [str(private / "lake" / "data") + "/"],
            )
        with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as connection:
            if not take_build_lock(connection, 0):
                raise SystemExit("check:ui: another run holds the build lock")
            run_id = records.start_run(
                connection, job="catalog", trigger="manual", git_sha=git_sha
            )
            records.begin_run(connection, run_id)
            catalog.run(
                JobContext(
                    connection=connection,
                    run_id=run_id,
                    project=project,
                    warehouse=DuckdbWarehouse(
                        build_path=private / "build.duckdb", marts=private / "marts"
                    ),
                    git_sha=git_sha,
                    args={},
                    secret_values=secret_values(project, os.environ),
                )
            )
            records.finish_run(connection, run_id, "passed", None)


def require_loopback(*extra: str) -> None:
    # The seed truncates tables, including when this script is called directly.
    for variable in ("DATABASE_URL", "MIGRATOR_DATABASE_URL", *extra):
        refusal = f"{variable} must point only to loopback hosts"
        try:
            options = psycopg.conninfo.conninfo_to_dict(os.environ[variable])
        except psycopg.ProgrammingError:
            raise SystemExit(refusal) from None
        if options.get("service") or os.environ.get("PGSERVICE"):
            raise SystemExit(refusal)
        hosts = str(options.get("host") or "").split(",")
        addresses = options.get("hostaddr") or os.environ.get("PGHOSTADDR", "")
        if addresses:
            hosts.extend(str(addresses).split(","))
        for host in hosts:
            try:
                loopback = host.lower() == "localhost" or ip_address(host).is_loopback
            except ValueError:
                loopback = False
            if not loopback:
                raise SystemExit(refusal)


def seed(project_root: Path, cache: Path, client: str) -> None:
    require_loopback()
    key = seed_key()
    if "MB_WEB_SEEDED_STACK" not in os.environ:
        prepare_api_semantic()
    saved = cache / key
    with psycopg.connect(os.environ["MIGRATOR_DATABASE_URL"]) as owner:
        owner.execute("delete from rate_limit")
        owner.execute("delete from oauth_client where name = %s", (client,))
        owner.execute("truncate run, catalog_node, catalog_sync cascade")
        # One curated team with one metric.
        owner.execute("delete from team_home")
        owner.execute(
            "insert into team_home (role, heading, updated_by) "
            "values ('finance', 'Finance', 'check:ui')"
        )
        owner.execute(
            "insert into team_home_item (home_role, position, kind, target_name) "
            "values ('finance', 0, 'metric', "
            "'ecommerce_sales.total_net_sales_excl_vat')"
        )
        if saved.exists():
            for table in SEEDED:
                statement = sql.SQL("copy {} from stdin").format(sql.Identifier(table))
                with owner.cursor().copy(statement) as copy:
                    copy.write((saved / table).read_bytes())
            # The copied ids are the ones the first run drew; the sequence
            # moves past them so a later run_step does not draw one again.
            owner.execute(
                "select setval(pg_get_serial_sequence('run_step', 'id'), "
                "(select coalesce(max(id), 0) + 1 from run_step), false)"
            )
            seed_records(owner, project_root)
            owner.commit()
            return
        owner.commit()
        run_catalog_job(project_root)
        # Only the current inputs' seed is ever read again.
        if cache.exists():
            shutil.rmtree(cache)
        writing = cache / f"{saved.name}.writing"
        writing.mkdir(parents=True)
        for table in SEEDED:
            statement = sql.SQL("copy {} to stdout").format(sql.Identifier(table))
            with owner.cursor().copy(statement) as copy:
                (writing / table).write_bytes(b"".join(bytes(part) for part in copy))
        writing.rename(saved)
        seed_records(owner, project_root)


def use_pinned_lake_extension() -> None:
    """The runner's warehouse loads DuckLake only from a pinned folder, which the
    jobs image sets. On a host, the folder is the testkit's cached copy of the
    pinned extension, as in the tests (docs/specs/2026-12-09-ducklake-marts.md, D9)."""
    testkit_on_path()
    from testkit import ducklake

    folder = ducklake.extension_directory()
    os.environ.setdefault("MB_DUCKDB_EXTENSION_DIR", str(folder))


if __name__ == "__main__":
    use_pinned_lake_extension()
    match sys.argv[1:]:
        case ["api-semantic"]:
            print(prepare_api_semantic())
        case ["stage", target]:
            stage(Path(target))
        case ["seed-records", target, entity_key]:
            require_loopback()
            with psycopg.connect(os.environ["MIGRATOR_DATABASE_URL"]) as owner:
                seed_records(owner, Path(target), entity_key)
        case ["seed", target, cache, client]:
            seed(Path(target), Path(cache), client)
        case ["runs"]:
            require_loopback()
            with psycopg.connect(os.environ["MIGRATOR_DATABASE_URL"]) as owner:
                seed_runs(owner)
        case ["sample-read"]:
            require_loopback()
            with psycopg.connect(os.environ["MIGRATOR_DATABASE_URL"]) as owner:
                seed_sample_read(owner)
        case ["inbox", person]:
            require_loopback("API_DATABASE_URL")
            with (
                psycopg.connect(os.environ["MIGRATOR_DATABASE_URL"]) as owner,
                psycopg.connect(os.environ["API_DATABASE_URL"], autocommit=True) as api,
            ):
                seed_inbox(owner, person)
                seed_team_alerts(owner, api, person)
        case _:
            raise SystemExit(
                "usage: check_ui_project.py api-semantic | stage <dir> | "
                "seed <dir> <cache> <client> | seed-records <dir> <entity-key> | "
                "inbox <person> (inbox and team alerts) | runs | sample-read"
            )
