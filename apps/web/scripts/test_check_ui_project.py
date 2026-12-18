import json
import os
import subprocess
import sys
from pathlib import Path

import pytest
from testkit.postgres import Database


def test_staged_ui_project_declares_the_annotation_its_trend_reads(
    tmp_path: Path,
) -> None:
    subprocess.run(
        [
            sys.executable,
            str(Path(__file__).with_name("check_ui_project.py")),
            "stage",
            str(tmp_path),
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    # The api refuses to start without the map of restricted domains.
    domains = json.loads((tmp_path / "catalog/model_domains.json").read_text())
    assert domains["version"] == 1
    catalog = json.loads((tmp_path / "catalog/pages.json").read_text())
    annotation = next(
        item for item in catalog["record_types"] if item["name"] == "annotation"
    )
    assert annotation["attach"]["metrics"] == [
        {"metric": "total_net_sales_excl_vat", "dataset": "ecommerce_sales"}
    ]
    assert annotation["fields"] == [{"name": "text", "type": "text", "max": 280}]


def test_example_entity_routes_do_not_shadow_each_other() -> None:
    from metrics_book.page_catalog import page_catalog_json

    project = Path(__file__).resolve().parents[3] / "examples/ecommerce"
    catalog = json.loads(page_catalog_json(project))
    patterns = [
        "/".join(
            "[]" if part.startswith("[") else part for part in page["path"].split("/")
        )
        for page in catalog["pages"]
    ]
    assert len(patterns) == len(set(patterns))


def test_inbox_seed_covers_read_unread_and_withheld_across_days(
    testkit_postgres: Database,
) -> None:
    from datetime import date
    from uuid import uuid4

    import psycopg
    from check_ui_project import seed_inbox
    from psycopg.types.json import Jsonb

    person = str(uuid4())
    with psycopg.connect(testkit_postgres.url("migrator")) as owner:
        owner.execute(
            'insert into "user"(id,name,email,provider) values(%s,%s,%s,%s)',
            (person, "Screenshot reader", f"{person}@example.com", "dev"),
        )
        # The catalog the api serves: an older passed sync, the current one,
        # and the sales metric with its dataset's semantic source digest.
        owner.execute(
            "insert into catalog_sync(git_sha,status,started_at) values "
            "('check-ui','passed',now()-interval '1 day')"
        )
        current = owner.execute(
            "insert into catalog_sync(git_sha,status) values('check-ui','passed') "
            "returning id"
        ).fetchone()
        assert current is not None
        digest = "a" * 64
        owner.execute(
            "insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs) "
            "values('dataset:ecommerce_sales','dataset','semantic','ecommerce_sales',"
            "'ecommerce_sales','{ecommerce_sales}',%s),"
            "('metric:ecommerce_sales.total_net_sales_excl_vat','metric','semantic',"
            "'total_net_sales_excl_vat','ecommerce_sales','{ecommerce_sales}','{}')",
            (Jsonb({"semantic_source_digest": digest}),),
        )
        seed_inbox(owner, person)
        seed_inbox(owner, person)
        rows = owner.execute(
            'select withheld,value,change,"group",read_at is not null,'
            "created_at::date,severity,catalog_sync_id,semantic_source_digest,"
            "rule,period "
            "from notification where recipient_user_id=%s",
            (person,),
        ).fetchall()
        # Three alerts of one value, and one alert with a value per channel.
        assert len(rows) == 6
        assert sum(row[4] for row in rows) == 2
        assert sum(not row[4] and row[1] is not None for row in rows) == 3
        channels = [row for row in rows if row[3]]
        assert sorted(next(iter(row[3].values())) for row in channels) == [
            "app",
            "store",
            "web",
        ]
        assert {row[9:] for row in channels} == {
            ("channel_sales_down", date(2026, 11, 16))
        }
        hidden = next(row for row in rows if row[0])
        assert hidden[1:4] == (None, None, {})
        assert hidden[7:9] == (None, None)
        # Every numeric row names the current catalog, so the api shows its value.
        assert {row[7:9] for row in rows if not row[0]} == {(current[0], digest)}
        # Just after midnight a value of 25 hours ago falls on a third day.
        assert len({row[5] for row in rows}) >= 2
        assert len({row[6] for row in rows}) == 2
        owner.rollback()


def test_team_alert_seed_is_idempotent_and_gives_the_dev_person_both_teams(
    testkit_postgres: Database,
) -> None:
    from uuid import uuid4

    import psycopg
    from check_ui_project import seed_team_alerts

    person = str(uuid4())
    email = f"{person}@example.com"
    with (
        psycopg.connect(testkit_postgres.url("migrator")) as owner,
        psycopg.connect(testkit_postgres.url("api_rw"), autocommit=True) as api,
    ):
        # The dev admin as check:ui makes them: a local claim accepted at sign-in,
        # which the guard keeps out of reach of a plain update.
        owner.execute(
            'insert into "user"(id,name,email,provider,email_verified_at_sign_in) '
            "values(%s,%s,%s,%s,true)",
            (person, "Screenshot reader", email, "dev"),
        )
        claim = owner.execute(
            "select access_local_claim(%s,'dev','test','bootstrap')", (email,)
        ).fetchone()
        assert claim is not None
        owner.execute("select access_accept_local_claim(%s,%s)", (claim[0], person))
        owner.execute(
            "insert into session(id,user_id,token,expires_at,updated_at) "
            "values(%s,%s,%s,now()+interval '1 hour',now())",
            (f"{person}-session", person, f"synthetic-{person}"),
        )
        owner.commit()
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            owner.execute(
                "update access_assignment set roles='{admin,finance}' "
                "where accepted_user_id=%s",
                (person,),
            )
        owner.rollback()
        seed_team_alerts(owner, api, person)
        seed_team_alerts(owner, api, person)
        roles = owner.execute("select access_person(%s)->'roles'", (person,)).fetchone()
        assert roles is not None
        assert {"admin", "finance", "marketing"} <= set(roles[0])
        editors = owner.execute(
            "select role,array_agg(user_id order by user_id) from team_alert_editor "
            "group by role order by role"
        ).fetchall()
        assert editors == [
            ("finance", sorted([person, "team-alert-ana", "team-alert-jonas"])),
            ("marketing", ["team-alert-peter"]),
        ]
        # The second run changes nothing, so each editor set has one revision.
        assert owner.execute(
            "select role,revision from team_alert_editor_set order by role"
        ).fetchall() == [("finance", 1), ("marketing", 1)]
        # Every access change went through the guarded functions, with audit.
        assert owner.execute(
            "select action,count(*) from audit_event where principal_id=%s "
            "and action in ('access_create','access_update',"
            "'access_alert_editors_set') "
            "group by action order by action",
            (person,),
        ).fetchall() == [
            ("access_alert_editors_set", 2),
            ("access_create", 4),
            ("access_update", 1),
        ]
        rules = owner.execute(
            "select role,count(*) from team_alert_rule group by role order by role"
        ).fetchall()
        assert rules == [("finance", 2), ("marketing", 1)]
        changes = owner.execute(
            "select action,before->'condition'->>'change',"
            "after->'condition'->>'change',"
            '(select name from "user" where id=actor) from team_alert_change '
            "where rule_id='d3a75321-6483-42cf-8eb1-41dc930d7a01' order by id"
        ).fetchall()
        assert changes == [
            ("create", None, "-8%", "Ana Berg"),
            ("update", "-8%", "-5%", "Jonas Berg"),
        ]
        assert owner.execute("select count(*) from team_alert_change").fetchone() == (
            4,
        )
        assert owner.execute(
            "select count(*) from team_alert_mute where user_id=%s", (person,)
        ).fetchone() == (1,)
        assert owner.execute(
            "select count(*) from alert_check where team_rule_id is not null"
        ).fetchone() == (0,)
        inbox = owner.execute(
            "select team_role,team_alert_label from notification "
            "where recipient_user_id=%s and team_rule_id is not null",
            (person,),
        ).fetchall()
        assert inbox == [("finance", "Net sales fall")]


def test_the_seed_loads_ducklake_from_the_pinned_folder_on_a_host(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Outside the jobs image nothing sets the folder, and the runner's warehouse
    # refuses to attach the lake without it.
    import importlib.util

    from testkit import ducklake

    monkeypatch.delenv("MB_DUCKDB_EXTENSION_DIR", raising=False)
    path = Path(__file__).with_name("check_ui_project.py")
    spec = importlib.util.spec_from_file_location("check_ui_project_seed", path)
    assert spec is not None and spec.loader is not None
    script = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(script)

    script.use_pinned_lake_extension()

    assert os.environ["MB_DUCKDB_EXTENSION_DIR"] == str(ducklake.extension_directory())
