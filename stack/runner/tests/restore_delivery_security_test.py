import re
from uuid import uuid4

import psycopg
import pytest
from psycopg import sql
from runner_support import REPOSITORY
from testkit.postgres import Database

from metrics_book_runner.restore import NOTIFICATION_TIMEZONE_PREDICATE


def recovery_finalization() -> str:
    runbook = (REPOSITORY / "docs/operations/backup-restore.md").read_text()
    block = re.search(r"```bash clear-logins\n(.*?)\n```", runbook, re.S)
    assert block is not None
    sql = (
        block[1]
        .split("-- restored-delivery-finalization:start\n", 1)[1]
        .split("-- restored-delivery-finalization:end", 1)[0]
    )
    assert block[1].index("BEGIN;") < block[1].index(sql) < block[1].index("COMMIT;")
    assert runbook.index("```bash clear-logins") < runbook.index("```bash start-api")
    return sql


def test_recovery_terminalizes_uncertain_deliveries_without_erasing_history(
    database: Database,
) -> None:
    with (
        psycopg.connect(database.url("migrator")) as connection,
        connection.transaction(force_rollback=True),
    ):
        # The real dispatcher must have no unrelated work to claim in this test.
        connection.execute("delete from notification_delivery")
        connection.execute("delete from alert_message")
        connection.execute("delete from alert_channel_event")
        user = "restore_" + uuid4().hex
        connection.execute(
            "insert into \"user\"(id,name,email,provider) values (%s,%s,%s,'dev')",
            (user, "Restored person", user + "@example.test"),
        )
        audit_id = connection.execute(
            "insert into audit_event(request_id,principal_kind,principal_id,"
            "action,resource_kind,resource_id,decision,status,reason,via) "
            "values (gen_random_uuid(),'person',%s,'read','dataset','test',"
            "'allow','ok','policy','api') returning id",
            (user,),
        ).fetchone()[0]
        sends = []
        for state in ("pending", "sending", "done", "failed"):
            send = connection.execute(
                """insert into action_send(action,connection,operation,entity_key,
                fields,requested_by,requested_by_kind,status,reason,requested_at,
                started_at,finished_at,body_digest,operation_digest)
                values ('approve','ticket','create','order_1','{}',%s,'person',%s,
                  case when %s='failed' then 'destination_refused' end, now(),
                  case when %s<>'pending' then now() end,
                  case when %s in ('done','failed') then now() end,
                  encode(sha256(convert_to(jsonb_build_object('action','approve',
                    'entity_key','order_1','fields','{}'::jsonb)::text,'UTF8')),'hex'),
                  repeat('a',64)) returning id,body_digest""",
                (user, state, state, state, state),
            ).fetchone()
            sends.append(send)
            connection.execute(
                """insert into action_send_grant(send_id,connection,operation,
                body_digest,operation_digest,audit_id,issued_at,expires_at,consumed_at)
                values (%s,'ticket','create',%s,repeat('a',64),%s,now(),
                now()+interval '5 minutes',case when %s<>'pending' then now() end)""",
                (*send, audit_id, state),
            )
            notification = connection.execute(
                """insert into notification(recipient_user_id,rule,severity,metric,
                period,"group",withheld,link) values (%s,%s,'info','sales',
                current_date,'{}',false,'/catalog/metrics/ecommerce/sales')
                returning id""",
                (user, state),
            ).fetchone()[0]
            for channel in ("email", "slack", "inbox"):
                connection.execute(
                    """insert into notification_delivery(notification_id,channel,
                    status,reason,due_at,batch_key,attempted_at)
                    values (%s,%s,%s,case when %s='done' then 'ok'
                        when %s='failed' then 'network' end,
                    case when %s='inbox' then now()+interval '1 day' else now() end,
                    %s,case when %s<>'pending' then now() end)""",
                    (notification, channel, state, state, state, channel, user, state),
                )
            message = connection.execute(
                """insert into alert_message(recipient_user_id,channel,rule,period)
                values (%s,'slack',%s,current_date) returning id""",
                (user, state),
            ).fetchone()[0]
            connection.execute(
                """insert into alert_message_event(message_id,sequence,
                recipient_user_id,channel,rule,kind,status,reason,due_at,
                attempted_at,handle,state,outcome,payload)
                values (%s,1,%s,'slack',%s,'fired',%s,case when %s='done' then 'ok'
                    when %s='failed' then 'network' end,now(),
                  case when %s<>'pending' then now() end,
                  case when %s='sending' then gen_random_uuid() end,'{}',
                  case when %s='sending' then 'send' end,
                  case when %s='sending'
                    then '{"message":[],"reply":null}'::jsonb end)""",
                (message, user, *[state] * 8),
            )
            connection.execute(
                """insert into alert_channel_event(channel,rule,period,sequence,kind,
                status,reason,attempted_at,handle,state,tries,not_before)
                values ('leadership',%s,current_date,1,'fired',%s,
                  case when %s='done' then 'ok' when %s='failed' then 'network' end,
                  case when %s<>'pending' then now() end,
                  case when %s='sending' then gen_random_uuid() end,'{}',
                  1,case when %s='pending' then now()+interval '5 minutes' end)""",
                (state,) * 7,
            )
        action_query = "select * from action_send order by id"
        event_query = (
            "select status,reason,kind,state,released_at is not null,outcome "
            "from alert_message_event "
            "where recipient_user_id=%s order by rule"
        )
        delivery_query = (
            "select * from notification_delivery order by notification_id,channel"
        )
        before_actions = connection.execute(action_query).fetchall()
        before_deliveries = connection.execute(delivery_query).fetchall()
        connection.execute(recovery_finalization())
        # An alert message event that was queued or being sent ends as a
        # failed send, and counts as released: it may have left after the backup,
        # so no later check sends it again. One that ended keeps its result.
        after_events = connection.execute(event_query, (user,)).fetchall()
        assert after_events == [
            ("done", "ok", "fired", {}, False, None),
            ("failed", "network", "fired", {}, False, None),
            ("failed", "sender_failed", "fired", {}, True, "send"),
            ("failed", "sender_failed", "fired", {}, True, "send"),
        ]
        channel_query = (
            "select status,reason,released_at is not null "
            "from alert_channel_event order by rule"
        )
        after_channels = connection.execute(channel_query).fetchall()
        assert after_channels == [
            ("done", "ok", False),
            ("failed", "network", False),
            ("failed", "sender_failed", True),
            ("failed", "sender_failed", True),
        ]
        for queue in ("alert_message", "alert_channel"):
            taken = connection.execute(f"select public.{queue}_take()").fetchone()
            assert taken == (None,)
        assert connection.execute(
            "select count(*) from action_send_grant"
        ).fetchone() == (0,)
        assert connection.execute(
            "select status,reason from action_send where requested_by=%s "
            "order by entity_key,status,reason",
            (user,),
        ).fetchall() == [
            ("done", None),
            ("failed", "destination_refused"),
            ("failed", "sender_failed"),
            ("failed", "sender_failed"),
        ]
        assert connection.execute(
            "select count(*) from notification_delivery "
            "where channel in ('email','slack') "
            "and status in ('pending','sending')"
        ).fetchone() == (0,)
        after_actions = connection.execute(action_query).fetchall()
        after_deliveries = connection.execute(delivery_query).fetchall()
        assert len(after_actions) == len(before_actions)
        assert len(after_deliveries) == len(before_deliveries) == 12
        for before, after in zip(before_actions, after_actions, strict=True):
            assert before[:8] == after[:8]  # Payload and requester survive.
            assert before[10:12] == after[10:12]  # Request/start times survive.
            assert before[13:] == after[13:]  # Digests survive.
            if before[8] in ("done", "failed"):
                assert before == after
        for before, after in zip(before_deliveries, after_deliveries, strict=True):
            assert before[:2] == after[:2]
            assert before[4:] == after[4:]
            if before[1] == "inbox" or before[2] in ("done", "failed"):
                assert before == after
            else:
                assert after[2:4] == ("failed", "sender_failed")
        for send, digest in sends:
            assert connection.execute(
                "select (public.action_send_take(%s,'ticket','create',"
                "%s,repeat('a',64))).id",
                (send, digest),
            ).fetchone() == (None,)
        assert connection.execute(
            "select public.notification_delivery_take()"
        ).fetchone() == (None,)
        assert connection.execute(
            "select count(*) from audit_event where id=%s", (audit_id,)
        ).fetchone() == (1,)
        # What a send kept to be continued with is in no backup, so none may be offered.
        offered = "select count(*) from action_send where continue_until is not null"
        connection.execute(
            "update action_send set continue_until=finished_at+interval '1 hour' "
            "where status='failed' and reason='destination_refused'"
        )
        assert connection.execute(offered).fetchone() == (1,)
        connection.execute(recovery_finalization())
        assert connection.execute(offered).fetchone() == (0,)
        assert connection.execute(action_query).fetchall() == after_actions
        assert connection.execute(event_query, (user,)).fetchall() == after_events
        assert connection.execute(channel_query).fetchall() == after_channels
        assert connection.execute(delivery_query).fetchall() == after_deliveries


def test_restore_timezone_predicate_matches_real_database(database: Database) -> None:
    query = (
        "select pg_get_functiondef("
        "'public.notification_timezone_valid(text)'::regprocedure)"
    )
    with (
        psycopg.connect(database.url("migrator")) as connection,
        connection.transaction(force_rollback=True),
    ):
        migrated = connection.execute(query).fetchone()
        connection.execute(
            "drop function public.notification_timezone_valid(text) cascade"
        )
        connection.execute(NOTIFICATION_TIMEZONE_PREDICATE)
        assert connection.execute(query).fetchone() == migrated
        assert connection.execute(
            "select public.notification_timezone_valid('Europe/Copenhagen'),"
            "public.notification_timezone_valid('forged/timezone'),"
            "public.notification_timezone_valid('UTC')"
        ).fetchone() == (True, False, True)


def test_action_checks_roundtrip_without_weakening_bounds(database: Database) -> None:
    with (
        psycopg.connect(database.url("migrator")) as connection,
        connection.transaction(force_rollback=True),
    ):
        definitions = connection.execute("""select conname,pg_get_constraintdef(oid)
            from pg_constraint where conrelid='public.action_send'::regclass
            and conname in ('action_send_body_check','action_send_requester_check')
            order by conname""").fetchall()
        assert len(definitions) == 2
        for name, definition in definitions:
            # pg_dump uses this deparser. Reparse its exact output as restore does.
            connection.execute(
                sql.SQL("alter table public.action_send drop constraint {}").format(
                    sql.Identifier(name)
                )
            )
            connection.execute(
                sql.SQL("alter table public.action_send add constraint {} {}").format(
                    sql.Identifier(name), sql.SQL(definition)
                )
            )
        assert (
            connection.execute("""select conname,pg_get_constraintdef(oid)
            from pg_constraint where conrelid='public.action_send'::regclass
            and conname in ('action_send_body_check','action_send_requester_check')
            order by conname""").fetchall()
            == definitions
        )
        insert = """insert into action_send(action,connection,operation,entity_key,
            fields,requested_by,requested_by_kind,body_digest,operation_digest)
            select 'approve','ticket','create',entity,fields,requester,kind,
            encode(sha256(convert_to(jsonb_build_object('action','approve',
              'entity_key',entity,'fields',fields)::text,'UTF8')),'hex'),repeat('a',64)
            from (select %s::text entity,%s::jsonb fields,%s::text requester,
                %s::text kind) input"""
        for entity, fields, requester, kind, refused in (
            ("a", "{}", "b", "person", None),
            ("a" * 1024, "{}", "b" * 256, "service_account", None),
            ("", "{}", "b", "person", "action_send_body_check"),
            ("a" * 1025, "{}", "b", "person", "action_send_body_check"),
            ("a", "[]", "b", "person", "action_send_body_check"),
            (
                "a",
                '{"text":"' + "x" * 40000 + '"}',
                "b",
                "person",
                "action_send_body_check",
            ),
            ("a", "{}", "", "person", "action_send_requester_check"),
            ("a", "{}", "b" * 257, "person", "action_send_requester_check"),
            ("a", "{}", "b", "other", "action_send_requester_check"),
        ):
            if refused is None:
                connection.execute(insert, (entity, fields, requester, kind))
            else:
                with (
                    pytest.raises(psycopg.errors.CheckViolation) as failure,
                    connection.transaction(),
                ):
                    connection.execute(insert, (entity, fields, requester, kind))
                assert failure.value.diag.constraint_name == refused
